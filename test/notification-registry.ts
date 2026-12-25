import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import type { StoredNotification } from "@/server/notification-provider-registry";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { defaultAppConfig } from "@/../test/app-config";

type Settings = ConstructorParameters<typeof NotificationProviderRegistry>[0];

/** The providers with what they need of the server. `primaryBaseURL` is its only setting, unless a test gives others. */
export function testRegistry(primaryBaseURL: string | null = null, notificationProxy?: string, settings?: Settings) {
    const runtime = ManagedRuntime.make(
        Notifications.layer.pipe(
            Layer.provide(OutgoingHttp.layer),
            Layer.provide(
                Layer.mock(SettingsStore, {
                    read: (key) =>
                        settings ? Effect.promise(() => settings.get(key)) : Effect.succeed(primaryBaseURL),
                })
            ),
            Layer.provide(
                Layer.succeed(AppConfig, {
                    ...defaultAppConfig,
                    notificationProxy: notificationProxy === undefined ? undefined : Redacted.make(notificationProxy),
                })
            )
        )
    );
    return new NotificationProviderRegistry(
        settings ?? { get: () => Promise.resolve(primaryBaseURL) },
        undefined,
        runtime
    );
}

/** Sends a message without a monitor. It fails with the original error of the provider. */
export async function sendDirectly(type: string, settings: StoredNotification, message: string) {
    const provider = await testRegistry().get(type);
    return provider?.send({ type, ...settings }, message);
}
