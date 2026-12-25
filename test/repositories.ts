import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { repositories } from "@/server/app-runtime";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { AuthLimits } from "@/server/services/auth-limits";
import { SettingsSaves } from "@/server/services/settings-saves";
import { Setup } from "@/server/services/setup";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The repositories and the login of a server without its runtime. Dispose of them before the store closes. */
export const makeRepositories = (store: SQLiteStore) =>
    ManagedRuntime.make(
        Layer.mergeAll(AuthLimits.layer, SettingsSaves.layer, Setup.layer).pipe(
            Layer.provideMerge(DatabaseMaintenance.layer),
            Layer.provideMerge(repositories),
            Layer.provideMerge(Sqlite.layerFromStore(store))
        )
    );
