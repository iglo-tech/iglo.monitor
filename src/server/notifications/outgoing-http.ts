import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import httpClient from "@/server/http-client";
import type { HttpClientOptions, HttpClientResponse } from "@/server/http-client";
import { tryDelivery } from "@/server/notifications/delivery-failed";
import type { CurrentDelivery, DeliveryFailed } from "@/server/notifications/delivery-failed";
import { DeliveryTimeout } from "@/server/notifications/delivery-timeout";
import { AppConfig } from "@/server/services/app-config";

type Options = Partial<Pick<HttpClientOptions, "headers" | "params" | "tls">> & {
    /** A status other than 2xx that the provider handles itself. */
    readonly isAccepted?: (status: number) => boolean;
};

const optionsOf = ({ isAccepted, ...options }: Options = {}): HttpClientOptions => ({
    ...options,
    ...(isAccepted && { validateStatus: (status) => (status >= 200 && status < 300) || isAccepted(status) }),
});
type Request = Effect.Effect<HttpClientResponse, DeliveryFailed, CurrentDelivery>;

/**
 * The HTTP client of the notification providers. It uses the proxy for notifications, refuses a redirect that would
 * drop the message, and fails for a status other than 2xx or after `DeliveryTimeout`. An interruption ends the request.
 * An address can be a stored setting of any type. The client refuses what is not an HTTP address.
 */
export class OutgoingHttp extends Context.Service<
    OutgoingHttp,
    {
        /** The proxy for notifications, for a provider that cannot use this client. */
        readonly proxy: AppConfig["Service"]["notificationProxy"];
        get(url: unknown, options?: Options): Request;
        /** An object is sent as JSON. */
        post(url: unknown, body: unknown, options?: Options): Request;
        put(url: unknown, body: unknown, options?: Options): Request;
    }
>()("iglo.monitor/notifications/OutgoingHttp") {
    static readonly layer = Layer.effect(
        OutgoingHttp,
        Effect.gen(function* () {
            const { notificationProxy } = yield* AppConfig;
            const proxy = notificationProxy && { proxy: Redacted.value(notificationProxy) };
            const request = (run: (transport: HttpClientOptions) => Promise<HttpClientResponse>) =>
                Effect.flatMap(DeliveryTimeout, (timeout) =>
                    tryDelivery((interruption) => run({ ...proxy, timeout, interruption }))
                );
            return {
                proxy: notificationProxy,
                get: (url, options) =>
                    request((transport) => httpClient.get(url, { ...optionsOf(options), ...transport })),
                post: (url, body, options) =>
                    request((transport) => httpClient.post(url, body, { ...optionsOf(options), ...transport })),
                put: (url, body, options) =>
                    request((transport) => httpClient.put(url, body, { ...optionsOf(options), ...transport })),
            };
        })
    );
}
