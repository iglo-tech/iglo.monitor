import { isUint8Array } from "node:util/types";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class SettingsError extends Schema.TaggedError<SettingsError>()("SettingsError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** Parsed JSON, or the raw value when it is not JSON. */
export type StoredValue = Schema.Json | Uint8Array | undefined;

export interface StoreSteps {
    /** Decides from a value that is stored at this moment. The error that it returns refuses the save. */
    check?: { key: string; refuse: (stored: StoredValue) => Error | null };
    /** Runs in one step with the commit, so no other code sees the new values before it. */
    onStored?: () => void;
}

const CACHE_TIME_MS = 60_000;

const ValueRow = Schema.Struct({ value: Schema.Unknown });
const NamedRow = Schema.Struct({ key: Schema.String, value: Schema.Unknown });
const ExistingRow = Schema.Struct({ id: Schema.Int, type: Schema.Unknown });

const toSettingsError = ({ message, cause }: SqliteError) => new SettingsError({ message, cause });

interface ParsedText {
    isJson: boolean;
    value: StoredValue;
}

function parseStored(stored: unknown): ParsedText {
    const text = String(stored);
    try {
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- What JSON.parse returns is JSON by definition.
        const value: Schema.Json = JSON.parse(text);
        return { isJson: true, value };
    } catch {
        return { isJson: false, value: isUint8Array(stored) ? stored : text };
    }
}

/**
 * The `setting` table. What was read stays in memory for one to two minutes, so a change by another program shows up
 * late. A read inside a transaction always asks the database.
 */
export class SettingsStore extends Context.Service<
    SettingsStore,
    {
        /** The caller names the shape it expects, because the stored values are not validated. */
        get<A, I>(key: string, schema: Schema.Codec<A, I>): Effect.Effect<A, SettingsError | Schema.SchemaError>;
        /** A missing setting is null. */
        read(key: string): Effect.Effect<StoredValue, SettingsError>;
        /** All settings of a type, always from the database. */
        readAll(type: string): Effect.Effect<Record<string, StoredValue>, SettingsError>;
        /** Any value that JSON can hold. */
        set(key: string, value: unknown, type: string | null): Effect.Effect<void, SettingsError>;
        /** Stores all values or none. It skips a key that exists with another type. */
        setAll(
            type: string,
            values: Readonly<Record<string, StoredValue>>,
            steps?: StoreSteps
        ): Effect.Effect<void, SettingsError>;
        /** For a database that was replaced. */
        readonly forget: Effect.Effect<void>;
    }
>()("iglo.monitor/services/SettingsStore") {
    static readonly layer = Layer.effect(
        SettingsStore,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const cache = new Map<string, { value: StoredValue; readAt: number }>();
            // A read that began before a change must not remember what it saw.
            let changes = 0;

            const forget = () => {
                changes += 1;
                cache.clear();
            };

            const load = Effect.fnUntraced(function* (key: string, remember: boolean) {
                const changesBefore = changes;
                const [row] = yield* sqlite
                    .getAll(ValueRow, "SELECT value FROM setting WHERE key = ? LIMIT 1", [key])
                    .pipe(Effect.mapError(toSettingsError));
                const { isJson, value } = parseStored(row?.value ?? null);
                const readAt = yield* Clock.currentTimeMillis;
                if (remember && isJson && changes === changesBefore) {
                    cache.set(key, { value, readAt });
                }
                return value;
            });
            const read = (key: string) =>
                Effect.flatMap(sqlite.inTransaction, (inTransaction) => {
                    const entry = inTransaction ? undefined : cache.get(key);
                    return entry === undefined ? load(key, !inTransaction) : Effect.succeed(entry.value);
                });

            const put = Effect.fnUntraced(function* (
                key: string,
                value: unknown,
                { type, onlyOfType }: { type: string | null; onlyOfType: boolean }
            ) {
                const text = JSON.stringify(value) ?? null;
                const [existing] = yield* sqlite.getAll(
                    ExistingRow,
                    "SELECT id, type FROM setting WHERE key = ? LIMIT 1",
                    [key]
                );
                if (existing === undefined) {
                    yield* sqlite.exec("INSERT INTO setting (key, value, type) VALUES (?, ?, ?)", [key, text, type]);
                } else if (!onlyOfType || existing.type === type) {
                    yield* sqlite.exec("UPDATE setting SET value = ?, type = ? WHERE id = ?", [
                        text,
                        type,
                        existing.id,
                    ]);
                }
            });
            const store = <E>(writes: Effect.Effect<void, SqliteError | E>, onStored: () => void = () => {}) => {
                const finish = sqlite.afterCommit(() => {
                    // All of them, so that nothing reads a value that a later save of the same transaction replaced.
                    forget();
                    onStored();
                });
                return sqlite.transaction(Effect.andThen(writes, finish));
            };
            const refuseBy = ({ key, refuse }: NonNullable<StoreSteps["check"]>) =>
                Effect.flatMap(read(key), (stored) => {
                    const cause = refuse(stored);
                    return cause === null
                        ? Effect.void
                        : Effect.fail(new SettingsError({ message: cause.message, cause }));
                });

            const clean = Effect.gen(function* () {
                yield* Effect.logDebug("Cache Cleaner is just started.");
                const now = yield* Clock.currentTimeMillis;
                for (const [key, { readAt }] of cache) {
                    if (now - readAt > CACHE_TIME_MS) {
                        cache.delete(key);
                        yield* Effect.logDebug(`Cache Cleaner deleted: ${key}`);
                    }
                }
            });
            yield* clean.pipe(
                Effect.delay(CACHE_TIME_MS),
                Effect.forever,
                Effect.annotateLogs(logModule("settings")),
                Effect.forkScoped
            );

            return SettingsStore.of({
                get: (key, schema) => Effect.flatMap(read(key), Schema.decodeUnknownEffect(schema)),
                read,
                readAll: Effect.fn("SettingsStore.readAll")(function* (type: string) {
                    const rows = yield* sqlite
                        .getAll(NamedRow, "SELECT key, value FROM setting WHERE type = ?", [type])
                        .pipe(Effect.mapError(toSettingsError));
                    return Object.fromEntries(rows.map(({ key, value }) => [key, parseStored(value).value]));
                }),
                set: Effect.fn("SettingsStore.set")((key: string, value: unknown, type: string | null) =>
                    store(put(key, value, { type, onlyOfType: false })).pipe(Effect.mapError(toSettingsError))
                ),
                setAll: Effect.fn("SettingsStore.setAll")(
                    (type: string, values: Readonly<Record<string, StoredValue>>, steps: StoreSteps = {}) => {
                        const check = steps.check ? refuseBy(steps.check) : Effect.void;
                        const writes = Effect.forEach(
                            Object.entries(values),
                            ([key, value]) => put(key, value, { type, onlyOfType: true }),
                            { discard: true }
                        );
                        return store(Effect.andThen(check, writes), steps.onStored).pipe(
                            Effect.catchTag("SqliteError", (error) => Effect.fail(toSettingsError(error)))
                        );
                    }
                ),
                forget: Effect.sync(forget),
            });
        })
    );
}
