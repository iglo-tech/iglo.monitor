import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { defaultAppConfig } from "@/../test/app-config";
import type { Connection } from "@/server/bun-websocket-server";
import { DatabaseMaintenance, DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { Realtime } from "@/server/realtime";
import { AppConfig } from "@/server/services/app-config";
import type { AppConfigValues } from "@/server/services/app-config";
import { DataDirectory, dataPathsIn } from "@/server/services/data-directory";
import { ErrorLog } from "@/server/services/error-log";
import { layerLoggingWith } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import { Settings } from "@/server/settings";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The WebSocket side of a server without the rest of it. Dispose of it before the store closes. */
export async function makeRealtime(
    store: SQLiteStore,
    config: Partial<AppConfigValues> = {},
    dataDir = "no-data-directory"
) {
    const logs: Array<string> = [];
    const logging = layerLoggingWith((name, level, ...parts) => logs.push([name, level, ...parts].join(" ")));
    const runtime = ManagedRuntime.make(
        Realtime.layer.pipe(
            Layer.provideMerge(DatabaseMaintenance.layer),
            Layer.provideMerge(SettingsStore.layer),
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provide(ErrorLog.layer),
            Layer.provide(Layer.succeed(DataDirectory, { paths: dataPathsIn(dataDir), create: Effect.void })),
            Layer.provide(Layer.succeed(AppConfig, { ...defaultAppConfig, ...config })),
            Layer.provideMerge(logging)
        )
    );
    const run = <A, E>(use: Parameters<typeof Realtime.use<A, E, never>>[0]) => runtime.runPromise(Realtime.use(use));
    return {
        adapter: await runtime.runPromise(Realtime.useSync((realtime) => realtime.adapter)),
        settings: new Settings(runtime),
        /** What the server logged through Effect. */
        logs,
        gate: new DatabaseMaintenanceCoordinator(runtime),
        accept: (request: Request, peer: string) => run((realtime) => realtime.accept(request, peer)),
        open: (ws: Connection) => run((realtime) => realtime.open(ws)),
        receive: (ws: Connection, message: string | Buffer) => run((realtime) => realtime.receive(ws, message)),
        dispose: () => runtime.dispose(),
    };
}
