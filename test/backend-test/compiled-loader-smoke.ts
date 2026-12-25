import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import { repositories } from "@/server/app-runtime";
import { Sqlite } from "@/server/services/sqlite";
import { MonitorRuntimeRegistry, OPTIONAL_MONITOR_TYPES } from "@/server/monitor-runtime-registry";
import { OPTIONAL_NOTIFICATION_PROVIDERS } from "@/server/notification-provider-registry";
import DomainExpiry from "@/server/domain-expiry";
import { VapidKeys } from "@/server/notifications/vapid-keys";
import { SettingsStore } from "@/server/services/settings-store";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { makeSettings } from "@/../test/settings";
import { testRegistry } from "@/../test/notification-registry";

const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
const server = {
    store,
    settings: makeSettings(store),
    config: defaultAppConfig,
    dataPaths: unusedDataPaths,
    getUserAgent: () => "iglo.monitor compiled loader smoke",
    // No database is open here, so without the services that read one when they are built.
    runtime: ManagedRuntime.make(Layer.provideMerge(repositories, Sqlite.layerFromStore(store))),
};
const monitorRegistry = new MonitorRuntimeRegistry(server);
const notificationRegistry = testRegistry();

const vapidSettings = new Map();
const settingsStore = Layer.mock(SettingsStore, {
    read: (key) => Effect.sync(() => vapidSettings.get(key)),
    set: (key, value) => Effect.sync(() => vapidSettings.set(key, value)),
});
const publicVapidKey = await Effect.runPromise(
    VapidKeys.use((keys) => keys.publicKey).pipe(Effect.provide(VapidKeys.layer.pipe(Layer.provide(settingsStore))))
);
if (!publicVapidKey || !vapidSettings.get("webpushPrivateVapidKey")) {
    throw new Error("Compiled Web Push VAPID generation failed");
}

const domainSupport = await DomainExpiry.checkSupport(
    { type: "http", url: "https://status.example.com/path" },
    {
        get: async () => null,
        set: async () => {},
        rdapDnsCache: {
            data: { services: [[["com"], ["https://rdap.example/"]]] },
            nextChecking: Number.POSITIVE_INFINITY,
            running: false,
        },
    }
);

for (const name of OPTIONAL_MONITOR_TYPES) {
    if (!(await monitorRegistry.get(name))) {
        throw new Error(`Monitor factory returned no instance for ${name}`);
    }
}

for (const name of OPTIONAL_NOTIFICATION_PROVIDERS) {
    if (!(await notificationRegistry.get(name))) {
        throw new Error(`Notification provider factory returned no instance for ${name}`);
    }
}

console.log(
    JSON.stringify({
        monitors: OPTIONAL_MONITOR_TYPES.length,
        notificationProviders: OPTIONAL_NOTIFICATION_PROVIDERS.length,
        optionalStartup: {
            domain: domainSupport.domain,
            webpush: true,
        },
    })
);
