import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import { Settings } from "@/server/settings";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The settings of a server without its runtime. Dispose of them before the store closes. */
export function makeSettings(store: SQLiteStore) {
    const runtime = ManagedRuntime.make(SettingsStore.layer.pipe(Layer.provide(Sqlite.layerFromStore(store))));
    return Object.assign(new Settings(runtime), { dispose: () => runtime.dispose() });
}
