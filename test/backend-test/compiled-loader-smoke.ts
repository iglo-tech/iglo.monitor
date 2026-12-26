import { noCertificates } from "@/../test/certificates";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import { repositories } from "@/server/app-runtime";
import { MonitorRuntimeRegistry, OPTIONAL_MONITOR_TYPES } from "@/server/monitor-runtime-registry";
import { OPTIONAL_NOTIFICATION_PROVIDERS } from "@/server/notification-provider-registry";
import { VapidKeys } from "@/server/notifications/vapid-keys";
import { DomainExpiry } from "@/server/services/domain-expiry";
import { layerLoggingWith } from "@/server/services/logging";
import { Rdap } from "@/server/services/rdap";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";
import { makeSettings } from "@/../test/settings";
import { testRegistry } from "@/../test/notification-registry";

const store = new SQLiteStore();
const vapidSettings = new Map<string, string>();
const settingsStore = Layer.mock(SettingsStore, {
    read: (key) => Effect.sync(() => vapidSettings.get(key)),
    set: (key, value) =>
        Effect.sync(() => {
            if (typeof value !== "string") {
                throw new TypeError(`This is not a key: ${String(value)}`);
            }
            vapidSettings.set(key, value);
        }),
});
const server = {
    store,
    settings: makeSettings(store),
    config: defaultAppConfig,
    dataPaths: unusedDataPaths,
    getUserAgent: () => "iglo.monitor compiled loader smoke",
    certificates: noCertificates,
    // No database is open here, so without the services that read one when they are built.
    runtime: ManagedRuntime.make(
        DomainExpiry.layerFromLegacy({ deliver: async () => {} }).pipe(
            Layer.provide(Rdap.layer),
            Layer.provide(settingsStore),
            Layer.provideMerge(repositories),
            Layer.provideMerge(Sqlite.layerFromStore(store)),
            // The output is the result alone.
            Layer.provideMerge(layerLoggingWith(() => {}))
        )
    ),
};
const monitorRegistry = new MonitorRuntimeRegistry(server);
const notificationRegistry = testRegistry();

const publicVapidKey = await Effect.runPromise(
    VapidKeys.use((keys) => keys.publicKey).pipe(Effect.provide(VapidKeys.layer.pipe(Layer.provide(settingsStore))))
);
if (!publicVapidKey || !vapidSettings.get("webpushPrivateVapidKey")) {
    throw new Error("Compiled Web Push VAPID generation failed");
}

// Without the list of IANA, the server uses the one that it ships with.
globalThis.fetch = Object.assign(() => Promise.reject(new Error("There is no network here")), {
    preconnect: globalThis.fetch.preconnect,
});
const domainSupport = await server.runtime.runPromise(
    DomainExpiry.use((domains) => domains.support({ type: "http", url: "https://status.example.com/path" }))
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
