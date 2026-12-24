import fs from "node:fs";
import path from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { runPendingUpgrades } from "@/server/db-migrations";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { DatabaseOpenError, makeDatabaseConnection } from "@/server/services/database-connection";
import type { DatabaseConnection } from "@/server/services/database-connection";
import { DatabaseTemplate } from "@/server/services/database-template";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStoreContract } from "@/server/sqlite-store";

// Installations with several database backends had this file. Nothing reads it any more.
const removeLegacyConfig = Effect.fnUntraced(function* (dataDir: string) {
    const file = path.join(dataDir, "db-config.json");
    const removed = yield* Effect.try({
        try: () => {
            const exists = fs.existsSync(file);
            if (exists) {
                fs.unlinkSync(file);
            }
            return exists;
        },
        catch: (cause) =>
            new DatabaseOpenError({ message: `Failed to prepare your database: ${errorMessage(cause)}`, cause }),
    });
    if (removed) {
        yield* Effect.logInfo("Removed legacy db-config.json (SQLite-only, config file no longer used)").pipe(
            Effect.annotateLogs(logModule("db"))
        );
    }
});

/** The connection to `kuma.db` in the data directory. */
export class KumaDatabase extends Context.Service<KumaDatabase, DatabaseConnection>()(
    "iglo.monitor/services/KumaDatabase"
) {
    /**
     * Opens and upgrades the database while it is built, so that `Sqlite` and every service that uses it start with a
     * ready one. The runtime closes it after the work that it runs has ended. The Promise code keeps using `store` (#115).
     */
    static readonly layerFromStore = (store: SQLiteStoreContract) =>
        Sqlite.layerFromStore(store).pipe(
            Layer.provideMerge(
                Layer.effect(
                    KumaDatabase,
                    Effect.gen(function* () {
                        const { paths } = yield* DataDirectory;
                        const { testMode } = yield* AppConfig;
                        const { prepare } = yield* DatabaseTemplate;
                        const connection = makeDatabaseConnection({
                            store,
                            sqlitePath: paths.sqlitePath,
                            template: prepare,
                            upgrade: runPendingUpgrades,
                            testMode,
                        });

                        yield* removeLegacyConfig(paths.dataDir);
                        // Before opening, not acquireRelease: an upgrade can take long, and a signal must not wait for it.
                        yield* Effect.addFinalizer(() => Effect.orDie(connection.dispose));
                        yield* connection.open;
                        return connection;
                    })
                )
            )
        );
}
