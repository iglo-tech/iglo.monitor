import { Database } from "bun:sqlite";
import fs from "node:fs";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { errorMessage } from "@/server/services/error-message";

export class SnapshotError extends Schema.TaggedError<SnapshotError>()("SnapshotError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

/** What uses the database and has to stop before its file is copied or replaced. */
export interface DatabaseUsers<StopError, StopServices, StartError, StartServices> {
    readonly stop: Effect.Effect<void, StopError, StopServices>;
    readonly start: Effect.Effect<void, StartError, StartServices>;
}

interface SnapshotOptions<E, R> {
    readonly sqlitePath: string;
    readonly connection: {
        readonly isOpen: () => boolean;
        readonly open: Effect.Effect<void, E, R>;
        readonly close: Effect.Effect<void, E, R>;
    };
    readonly copy?: (source: string, destination: string) => Promise<void> | void;
}

const attempt = <A>(work: () => A) =>
    Effect.try({ try: work, catch: (cause) => new SnapshotError({ message: errorMessage(cause), cause }) });

/** Also a defect, because the server has to work again after any failure. */
const failureOf = <E, R>(step: Effect.Effect<void, E, R>) =>
    Effect.map(Effect.exit(step), (exit): ReadonlyArray<unknown> =>
        Exit.isFailure(exit) ? [Cause.squash(exit.cause)] : []
    );

function invalidity(file: string) {
    using db = new Database(file, { strict: true });
    const check = db.query<{ readonly quick_check: string }, []>("PRAGMA quick_check").get();
    if (check?.quick_check !== "ok") {
        return "Snapshot failed SQLite integrity validation.";
    }
    const tables = db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('monitor', 'setting', 'user')")
        .all();
    if (tables.length !== 3) {
        return "Snapshot is not an iglo.monitor database.";
    }
    return db.query("PRAGMA foreign_key_check").all().length > 0 ? "Snapshot failed foreign-key validation." : null;
}

const validate = (file: string) =>
    attempt(() => invalidity(file)).pipe(
        Effect.ensuring(
            Effect.sync(() => {
                fs.rmSync(`${file}-shm`, { force: true });
                fs.rmSync(`${file}-wal`, { force: true });
            })
        ),
        Effect.flatMap((problem) =>
            problem === null ? Effect.void : Effect.fail(new SnapshotError({ message: problem }))
        )
    );

/**
 * Saves the database file and puts it back, for the browser tests. Only development loads this module, so it is not part
 * of the executable.
 */
export function makeDatabaseSnapshot<E, R>({ sqlitePath, connection, copy = fs.cpSync }: SnapshotOptions<E, R>) {
    const snapshotPath = `${sqlitePath}.e2e-snapshot`;
    let phase = "idle";
    const enter = (next: string) =>
        Effect.sync(() => {
            phase = next;
        });
    /** One at a time and to its end, also if the client is gone. */
    const alone = <WorkError, Services>(work: Effect.Effect<void, WorkError, Services>) =>
        DatabaseMaintenance.use((gate) => gate.maintain(Effect.uninterruptible(Effect.ensuring(work, enter("idle")))));

    const openAgain = Effect.suspend(() => (connection.isOpen() ? Effect.void : connection.open));
    const startIfOpen = <StartError, Services>(start: Effect.Effect<void, StartError, Services>) =>
        Effect.suspend(() => (connection.isOpen() ? start : Effect.void));

    const take = <E1, R1, E2, R2>({ stop, start }: DatabaseUsers<E1, R1, E2, R2>) =>
        alone(
            Effect.gen(function* () {
                yield* enter("quiescing");
                const taken = yield* Effect.exit(
                    Effect.gen(function* () {
                        yield* stop;
                        yield* connection.close;
                        yield* enter("copying");
                        yield* Effect.tryPromise({
                            try: async () => copy(sqlitePath, snapshotPath),
                            catch: (cause) => new SnapshotError({ message: "Unable to copy SQLite DB.", cause }),
                        });
                    })
                );
                const failures = [
                    ...(yield* failureOf(openAgain)),
                    ...(yield* failureOf(startIfOpen(Effect.andThen(enter("rehydrating"), start)))),
                ];
                if (failures.length > 0) {
                    const all = Exit.isFailure(taken) ? [Cause.squash(taken.cause), ...failures] : failures;
                    const message = "Snapshot copy and recovery failed";
                    return yield* new SnapshotError({ message, cause: new AggregateError(all, message) });
                }
                return yield* taken;
            })
        );

    const restore = <E1, R1, E2, R2>({ stop, start }: DatabaseUsers<E1, R1, E2, R2>) =>
        Effect.suspend(() => {
            const suffix = crypto.randomUUID();
            const restorePath = `${sqlitePath}.e2e-restore-${suffix}`;
            /** It exists from the moment the current file is moved away until the snapshot is in use, or it is back. */
            const backupPath = `${sqlitePath}.e2e-backup-${suffix}`;

            const replace = Effect.gen(function* () {
                yield* stop;
                yield* enter("restoring");
                yield* connection.close;
                yield* attempt(() => {
                    fs.renameSync(sqlitePath, backupPath);
                    fs.renameSync(restorePath, sqlitePath);
                });
                yield* connection.open;
                yield* enter("rehydrating");
                yield* start;
                yield* attempt(() => fs.rmSync(backupPath, { force: true }));
            });

            const goBack = Effect.gen(function* () {
                const failures = [...(yield* failureOf(stop))];
                const mustClose = fs.existsSync(backupPath) && connection.isOpen();
                const closing = mustClose ? yield* failureOf(connection.close) : [];
                failures.push(...closing);
                if (fs.existsSync(backupPath) && closing.length === 0) {
                    const putBack = attempt(() => {
                        fs.rmSync(sqlitePath, { force: true });
                        fs.renameSync(backupPath, sqlitePath);
                    });
                    failures.push(...(yield* failureOf(putBack)));
                }
                const reopening = yield* failureOf(openAgain);
                return [...failures, ...reopening, ...(yield* failureOf(startIfOpen(start)))];
            });

            return alone(
                Effect.gen(function* () {
                    if (!fs.existsSync(snapshotPath)) {
                        return yield* new SnapshotError({ message: "Snapshot doesn't exist." });
                    }
                    yield* enter("validating");
                    yield* attempt(() => fs.copyFileSync(snapshotPath, restorePath));
                    yield* validate(restorePath);

                    yield* enter("quiescing");
                    const replaced = yield* Effect.exit(replace);
                    if (Exit.isSuccess(replaced)) {
                        return;
                    }
                    const failures = yield* goBack;
                    if (failures.length > 0) {
                        const message = "Snapshot restore and recovery failed";
                        const all = [Cause.squash(replaced.cause), ...failures];
                        return yield* new SnapshotError({ message, cause: new AggregateError(all, message) });
                    }
                    return yield* replaced;
                }).pipe(Effect.ensuring(Effect.sync(() => fs.rmSync(restorePath, { force: true }))))
            );
        });

    return { phase: () => phase, take, restore };
}
