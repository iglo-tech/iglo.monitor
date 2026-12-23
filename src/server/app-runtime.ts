import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { DataRetention } from "@/server/jobs/clear-old-data";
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
 * The composition root of the Effect services. The server entry calls it once, with the instances
 * that are not rewritten yet; a rewrite replaces its `layerFrom...` line with a real layer.
 */
export function makeAppRuntime({ store, settings, heartbeatData }: LegacyInstances) {
    const interop = Layer.mergeAll(
        Sqlite.layerFromStore(store),
        SettingsStore.layerFromSettings(settings),
        HeartbeatCache.layerFromDataPlane(heartbeatData)
    );
    return ManagedRuntime.make(DataRetention.layer.pipe(Layer.provide(interop), Layer.provideMerge(layerLogging)));
}

/** What Promise-based code needs to call a service: `runtime.runPromise(DataRetention.use(...))`. */
export type AppRuntime = ReturnType<typeof makeAppRuntime>;
