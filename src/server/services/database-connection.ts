import fs from "node:fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DatabaseTemplateError } from "@/server/services/database-template";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { Sqlite, toSqliteError } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import type { SQLiteStoreContract } from "@/server/sqlite-store";

export class DatabaseOpenError extends Schema.TaggedError<DatabaseOpenError>()("DatabaseOpenError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

export interface DatabaseConnection {
    /**
     * Creates the file if there is none, connects and upgrades. A failure leaves the connection closed. It is a
     * defect, a `DatabaseOpenError`, because a signal while the connection is closed again would replace an error.
     */
    readonly open: Effect.Effect<void>;
    /** Writes the WAL into the database file and closes the connection, which stays open if that fails. */
    readonly close: Effect.Effect<void, SqliteError>;
    /** `close` for the end of the process: a failure is reported, but the connection is closed in any case. */
    readonly dispose: Effect.Effect<void, SqliteError>;
    /** The size of the database file in bytes. */
    readonly size: Effect.Effect<number, SqliteError>;
    /** Gives the space of deleted rows back to the file system. */
    readonly shrink: Effect.Effect<void, SqliteError>;
}

interface DatabaseOptions {
    readonly store: Pick<
        SQLiteStoreContract,
        "connect" | "close" | "isOpen" | "exec" | "getAll" | "getCell" | "transact"
    >;
    readonly sqlitePath: string;
    readonly template: Effect.Effect<string, DatabaseTemplateError>;
    readonly upgrade: Effect.Effect<void, SqliteError, Sqlite>;
    /** Keeps the journal in memory. */
    readonly testMode: boolean;
}

const query = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: toSqliteError });

/** One SQLite file: how it is created, opened, upgraded and closed. Its owner decides when. */
export function makeDatabaseConnection(options: DatabaseOptions): DatabaseConnection {
    const { store, sqlitePath, template, upgrade, testMode } = options;

    const logConfiguration = Effect.gen(function* () {
        yield* Effect.logDebug("SQLite config:");
        yield* Effect.logDebug(yield* query(() => store.getAll("PRAGMA journal_mode")));
        yield* Effect.logDebug(yield* query(() => store.getAll("PRAGMA cache_size")));
        yield* Effect.logDebug(`SQLite Version: ${yield* query(() => store.getCell("SELECT sqlite_version()"))}`);
    });

    const connect = Effect.gen(function* () {
        yield* Effect.logInfo("Database Type: sqlite (bun:sqlite)");
        const templatePath = fs.existsSync(sqlitePath) ? null : yield* template;
        yield* query(() => store.connect({ sqlitePath, templatePath, testMode }));
        yield* upgrade.pipe(Effect.provide(Sqlite.layerFromStore(store)));
        yield* logConfiguration;
        yield* Effect.logInfo("Connected to the database");
    });

    // SQLite itself takes care of the WAL here. The first error matters, not that of closing a broken database.
    const abandon = Effect.ignore(query(() => store.close()));

    const close = Effect.gen(function* () {
        if (!store.isOpen()) {
            return;
        }
        yield* Effect.logInfo("Closing the database");
        yield* query(() => store.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
        yield* query(() => store.close());
        yield* Effect.logInfo("Database closed");
    }).pipe(Effect.uninterruptible, Effect.annotateLogs(logModule("db")));

    return {
        open: connect.pipe(
            Effect.mapError(
                (cause) =>
                    new DatabaseOpenError({
                        message: `Failed to prepare your database: ${errorMessage(cause)}`,
                        cause,
                    })
            ),
            Effect.orDie,
            Effect.onError(() => abandon),
            Effect.annotateLogs(logModule("db"))
        ),
        close,
        dispose: Effect.onError(close, () => abandon),
        size: query(() => fs.promises.stat(sqlitePath)).pipe(Effect.map(({ size }) => size)),
        shrink: query(() => store.exec("VACUUM")),
    };
}
