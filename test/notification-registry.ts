import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import type { StoredNotification } from "@/server/notification-provider-registry";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import type { Provider } from "@/server/notifications/provider";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { defaultAppConfig } from "@/../test/app-config";

type Settings = ConstructorParameters<typeof NotificationProviderRegistry>[0];
type Loaders = ConstructorParameters<typeof NotificationProviderRegistry>[1];

/** A provider that calls `send` instead of a service. */
export const fakeProvider = (type: string, send: () => string): Provider => ({ type, send: () => Effect.sync(send) });

/** The providers with what they need of the server. `primaryBaseURL` is its only setting, unless a test gives others. */
export function testRegistry(
    primaryBaseURL: string | null = null,
    notificationProxy?: string,
    settings?: Settings,
    loaders?: Loaders
) {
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
        loaders,
        runtime
    );
}

/** The same with providers of the test. */
export const fakeRegistry = (loaders: Loaders) => testRegistry(null, undefined, undefined, loaders);

/** Sends a message without a monitor. It fails with the original error of the provider. */
export async function sendDirectly(type: string, settings: StoredNotification, message: string) {
    const provider = await testRegistry().get(type);
    return provider?.send({ type, ...settings }, message);
}
