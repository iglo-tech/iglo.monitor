import * as Effect from "effect/Effect";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";

/** Gives some free pages of `kuma.db` back, and writes the changes in its log to the file. A failure is only logged. */
export const incrementalVacuum = Effect.gen(function* () {
    const sqlite = yield* Sqlite;
    yield* Effect.logDebug("Running incremental_vacuum and wal_checkpoint(PASSIVE)...");
    yield* sqlite.exec("PRAGMA incremental_vacuum(200)");
    yield* sqlite.exec("PRAGMA wal_checkpoint(PASSIVE)");
}).pipe(
    Effect.catchTag("SqliteError", (error) => Effect.logError(`Failed: ${error.message}`)),
    Effect.annotateLogs(logModule("incrementalVacuum"))
);
