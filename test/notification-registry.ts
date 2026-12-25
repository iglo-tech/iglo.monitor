import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { DEFAULT_TIMEOUT } from "@/server/http-client";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import type { StoredNotification } from "@/server/notification-provider-registry";
import { DeliveryTimeout } from "@/server/notifications/delivery-timeout";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import type { Provider } from "@/server/notifications/provider";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { defaultAppConfig } from "@/../test/app-config";

type Loaders = ConstructorParameters<typeof NotificationProviderRegistry>[2];

interface ServerParts {
    readonly primaryBaseURL?: string | null;
    readonly notificationProxy?: string;
    /** All settings of the server. Without them, `primaryBaseURL` is the only one. */
    readonly settings?: ReadonlyMap<string, string>;
    /** Providers of the test instead of the real ones. */
    readonly loaders?: Loaders;
    /** Milliseconds. */
    readonly timeout?: number;
}

/** A provider that calls `send` instead of a service. */
export const fakeProvider = (type: string, send: () => string): Provider => ({ type, send: () => Effect.sync(send) });

/** The providers with what they need of the server. */
export function testRegistry({
    primaryBaseURL,
    notificationProxy,
    settings,
    loaders,
    timeout = DEFAULT_TIMEOUT,
}: ServerParts = {}) {
    const proxy = notificationProxy === undefined ? undefined : Redacted.make(notificationProxy);
    const runtime = ManagedRuntime.make(
        Notifications.layer.pipe(
            Layer.provide(OutgoingHttp.layer),
            Layer.provide(
                Layer.mock(SettingsStore, {
                    read: (key) => Effect.succeed((settings ? settings.get(key) : primaryBaseURL) ?? null),
                })
            ),
            Layer.provide(
                Layer.succeed(AppConfig, {
                    ...defaultAppConfig,
                    notificationProxy: proxy,
                })
            ),
            Layer.provide(Layer.succeed(DeliveryTimeout, timeout))
        )
    );
    return new NotificationProviderRegistry(runtime, proxy, loaders);
}

/** Sends a message without a monitor. It fails with the original error of the provider. */
export async function sendDirectly(type: string, settings: StoredNotification, message: string) {
    const provider = await testRegistry().get(type);
    return provider?.send({ type, ...settings }, message);
}
