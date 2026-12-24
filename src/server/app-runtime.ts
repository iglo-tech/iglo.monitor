import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { Arguments } from "@/server/args";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { ErrorLog } from "@/server/services/error-log";
import { HeartbeatCache } from "@/server/services/heartbeat-cache";
import { layerLogging } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";

interface LegacyInstances {
    store: Parameters<typeof Sqlite.layerFromStore>[0];
    settings: Parameters<typeof SettingsStore.layerFromSettings>[0];
    heartbeatData: Parameters<typeof HeartbeatCache.layerFromDataPlane>[0];
}

/**
 * The composition root of the Effect services. The server entry calls it once, with the arguments of the
 * process and the instances that are not rewritten yet; a rewrite replaces its `layerFrom...` line with a
 * real layer.
 */
export function makeAppRuntime(args: Arguments, { store, settings, heartbeatData }: LegacyInstances) {
    const interop = Layer.mergeAll(
        Sqlite.layerFromStore(store),
        SettingsStore.layerFromSettings(settings),
        HeartbeatCache.layerFromDataPlane(heartbeatData)
    );
    return ManagedRuntime.make(
        Layer.mergeAll(
            DataRetention.layer.pipe(Layer.provide(interop)),
            ErrorLog.layer.pipe(Layer.provideMerge(DataDirectory.layer)),
            DatabaseMaintenance.layer,
            Notifications.layer.pipe(Layer.provide(OutgoingHttp.layer), Layer.provide(interop))
        ).pipe(Layer.provideMerge(AppConfig.layerFromArgs(args)), Layer.provideMerge(layerLogging))
    );
}

/** What Promise-based code needs to call a service: `runtime.runPromise(DataRetention.use(...))`. */
export type AppRuntime = ReturnType<typeof makeAppRuntime>;
