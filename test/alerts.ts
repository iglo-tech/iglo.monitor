import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Notification } from "@/server/notification";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import type { StoredNotification } from "@/server/notification-provider-registry";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import { layerLogging } from "@/server/services/logging";
import { AlertNotPrepared, MonitorAlerts } from "@/server/services/monitor-alerts";
import type { StatusAlert } from "@/server/services/monitor-alerts";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

const isObject = (settings: unknown): settings is StoredNotification =>
    typeof settings === "object" && settings !== null;

/** The alerts of a server without its runtime. A test can replace `Notification.send`, or `send` of the result. */
export function makeAlerts(store: SQLiteStore, registry = new NotificationProviderRegistry({ get: async () => null })) {
    const runtime = ManagedRuntime.make(
        MonitorAlerts.layerFromLegacy({
            deliver: async (settings, ...message) => {
                if (!isObject(settings)) {
                    throw new TypeError("The settings are not an object");
                }
                await Notification.send(registry, settings, ...message);
            },
        }).pipe(
            Layer.provide(Layer.merge(HeartbeatRepository.layer, NotificationLinkRepository.layer)),
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provideMerge(layerLogging)
        )
    );
    return {
        due: (monitorID: number, time: string, tolerance: number) =>
            runtime.runPromise(MonitorAlerts.use((alerts) => alerts.due(monitorID, time, tolerance))),
        send: (alert: StatusAlert) => runtime.runPromise(MonitorAlerts.use((alerts) => alerts.send(alert))),
    };
}

type Alerts = ReturnType<typeof makeAlerts>;

/** Calls `send` as it is at the time of the call. */
export const alertsLayer = (alerts: Alerts) =>
    Layer.succeed(MonitorAlerts, {
        due: (monitorID, time, tolerance) => Effect.promise(() => alerts.due(monitorID, time, tolerance)),
        send: (alert) =>
            Effect.tryPromise({
                try: () => alerts.send(alert),
                catch: (cause) =>
                    new AlertNotPrepared({ message: cause instanceof Error ? cause.message : String(cause), cause }),
            }),
    });
