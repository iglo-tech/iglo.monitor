import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { Arguments } from "@/server/args";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { DatabaseTemplate } from "@/server/services/database-template";
import { KumaDatabase } from "@/server/services/kuma-database";
import { layerLogging } from "@/server/services/logging";
import type { SQLiteStoreContract } from "@/server/sqlite-store";

/**
 * The database that the server would use with these arguments. `context()` opens and upgrades it, as a start of the
 * server does, and `dispose()` closes it.
 */
export const makeDatabaseRuntime = (args: Arguments, store: SQLiteStoreContract) =>
    ManagedRuntime.make(
        Layer.merge(AccountRepository.layer, SessionRepository.layer).pipe(
            Layer.provideMerge(KumaDatabase.layerFromStore(store)),
            Layer.provide(DatabaseTemplate.layer),
            Layer.provide(Layer.effectDiscard(DataDirectory.use(({ create }) => create))),
            Layer.provide(DataDirectory.layer),
            Layer.provide(AppConfig.layerFromArgs(args)),
            Layer.provideMerge(layerLogging)
        )
    );
