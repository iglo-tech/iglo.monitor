import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { makeAlertSender } from "@/server/alert-sender";
import { Notification } from "@/server/notification";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import type { StoredNotification } from "@/server/notification-provider-registry";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import { layerLogging } from "@/server/services/logging";
import { MonitorAlerts } from "@/server/services/monitor-alerts";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

const isObject = (settings: unknown): settings is StoredNotification =>
    typeof settings === "object" && settings !== null;

/** The alerts of a server without its runtime. A test can replace `Notification.send`. */
export const makeAlerts = (
    store: SQLiteStore,
    registry = new NotificationProviderRegistry({ get: async () => null })
) =>
    makeAlertSender(
        ManagedRuntime.make(
            MonitorAlerts.layerFromLegacy({
                deliver: async (settings, ...message) => {
                    if (!isObject(settings)) {
                        throw new TypeError("The settings are not an object");
                    }
                    await Notification.send(registry, settings, ...message);
                },
            }).pipe(
                Layer.provide(NotificationLinkRepository.layer),
                Layer.provide(Sqlite.layerFromStore(store)),
                Layer.provideMerge(layerLogging)
            )
        )
    );
