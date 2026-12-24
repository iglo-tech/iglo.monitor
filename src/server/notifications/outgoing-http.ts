import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import httpClient from "@/server/http-client";
import type { HttpClientOptions, HttpClientResponse } from "@/server/http-client";
import { tryDelivery } from "@/server/notifications/delivery-failed";
import type { CurrentDelivery, DeliveryFailed } from "@/server/notifications/delivery-failed";
import { AppConfig } from "@/server/services/app-config";

type Options = Partial<Pick<HttpClientOptions, "headers" | "params" | "tls">>;
/** A stored setting. The client refuses what is not an HTTP address. */
type Address = string | null | undefined;
type Request = Effect.Effect<HttpClientResponse, DeliveryFailed, CurrentDelivery>;

/**
 * The HTTP client of the notification providers. It uses the proxy for notifications, refuses a redirect that would
 * drop the message, and fails for a status other than 2xx or after the timeout of the server. An interruption ends the request.
 */
export class OutgoingHttp extends Context.Service<
    OutgoingHttp,
    {
        get(url: Address, options?: Options): Request;
        /** An object is sent as JSON. */
        post(url: Address, body: unknown, options?: Options): Request;
    }
>()("iglo.monitor/notifications/OutgoingHttp") {
    static readonly layer = Layer.effect(
        OutgoingHttp,
        Effect.gen(function* () {
            const { notificationProxy } = yield* AppConfig;
            const proxy = notificationProxy && { proxy: Redacted.value(notificationProxy) };
            const request = (run: (transport: HttpClientOptions) => Promise<HttpClientResponse>) =>
                tryDelivery((interruption) => run({ ...proxy, interruption }));
            return {
                get: (url, options) => request((transport) => httpClient.get(url, { ...options, ...transport })),
                post: (url, body, options) =>
                    request((transport) => httpClient.post(url, body, { ...options, ...transport })),
            };
        })
    );
}
