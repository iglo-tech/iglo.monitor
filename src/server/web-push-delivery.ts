import https from "node:https";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import tls from "node:tls";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RequestDetails } from "web-push";
import { HttpClientError, parseProxy } from "@/server/http-client";
import { DeliveryTimeout } from "@/server/notifications/delivery-timeout";
import { openProxyTunnel } from "@/server/proxy-tunnel";

interface Answer {
    status: number;
    statusText: string;
    data: string;
}

/** Why a web push was not delivered is in `cause`, which the delivery boundary describes to the owner. */
export class WebPushFailed extends Schema.TaggedError<WebPushFailed>()("WebPushFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const failed = (cause: unknown) => new WebPushFailed({ message: "The web push was not delivered", cause });

const hostOf = (url: URL) => url.hostname.replaceAll(/^\[|\]$/g, "");

/** The notification proxy as the tunnel wants it. */
function tunnelProxy(address: string) {
    const url = parseProxy(address);
    const protocol = url.protocol === "https:" ? "https" : "http";
    return {
        protocol,
        host: hostOf(url),
        port: Number(url.port) || (protocol === "https" ? 443 : 80),
        auth: url.username !== "" || url.password !== "",
        username: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
    };
}

/**
 * Aborted when the delivery ends, however it ends. It is made before any connection, so that an interruption also ends
 * one that is still being opened.
 */
const deliveryEnd = Effect.acquireRelease(
    Effect.sync(() => new AbortController()),
    (controller) => Effect.sync(() => controller.abort())
);

/** A tunnel through the proxy, until the delivery ends. It has its own time limit. */
const openTunnel = (proxy: string, target: URL, limit: number) =>
    Effect.try({ try: () => tunnelProxy(proxy), catch: failed }).pipe(
        Effect.flatMap((address) =>
            openProxyTunnel(address, `${target.hostname}:${target.port || 443}`, limit).pipe(
                Effect.mapError(({ cause }) => failed(cause))
            )
        )
    );

/**
 * An agent of its own, so that the delivery owns the socket: a request that is given up before the socket has connected
 * does not close it. Bun ignores `createConnection` with `agent: false`.
 */
function ownAgent(host: string, port: number, tunnel: Socket | undefined, end: AbortSignal) {
    const agent = new https.Agent();
    const servername = isIP(host) ? "" : host;
    agent.createConnection = () => {
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- tsgolint reads `tls.connect` as an error type, tsc does not.
        const socket: Socket = tls.connect(tunnel ? { socket: tunnel, host, servername } : { host, port, servername });
        // It can be asked for after the end.
        if (end.aborted) {
            socket.destroy();
        } else {
            end.addEventListener("abort", () => socket.destroy(), { once: true });
        }
        return socket;
    };
    return agent;
}

/** An interruption ends the request and closes its connection. */
const exchange = (options: https.RequestOptions, body: RequestDetails["body"]) =>
    Effect.callback<Answer, WebPushFailed>((resume, signal) => {
        const fail = (error: Error) => resume(Effect.fail(failed(error)));
        const request = https.request({ ...options, signal }, (response) => {
            const chunks: Array<Buffer> = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("error", fail);
            response.on("end", () =>
                resume(
                    Effect.succeed({
                        status: response.statusCode ?? 0,
                        statusText: response.statusMessage ?? "",
                        data: Buffer.concat(chunks).toString(),
                    })
                )
            );
        });
        request.on("error", fail);
        request.end(body);
    });

/**
 * Sends a request that `web-push` has built, with one time limit for the whole delivery. A delivery that is given up or
 * interrupted leaves no connection open. Not with the HTTP client, because `fetch` applies `NO_PROXY` to every proxy.
 */
export const sendWebPush = Effect.fn("sendWebPush")(function* (
    { endpoint, method, headers, body }: RequestDetails,
    proxy: string | undefined
) {
    const limit = yield* DeliveryTimeout;
    const started = yield* Clock.currentTimeMillis;
    const target = yield* Effect.try({ try: () => new URL(endpoint), catch: failed });
    const host = hostOf(target);
    const port = Number(target.port) || 443;
    const end = (yield* deliveryEnd).signal;
    const tunnel = proxy ? yield* openTunnel(proxy, target, limit) : undefined;
    const spent = (yield* Clock.currentTimeMillis) - started;

    const answer = yield* exchange(
        {
            method,
            hostname: host,
            port,
            path: `${target.pathname}${target.search}`,
            headers,
            agent: ownAgent(host, port, tunnel, end),
        },
        body
    ).pipe(
        Effect.timeoutOrElse({
            duration: Math.max(0, limit - spent),
            orElse: () =>
                Effect.fail(failed(new HttpClientError(`timeout of ${limit}ms exceeded`, null, "ECONNABORTED"))),
        })
    );

    if (answer.status < 200 || answer.status > 299) {
        const response = { ...answer, headers: new Headers(), url: target.href, request: null };
        return yield* failed(new HttpClientError(`Request failed with status code ${answer.status}`, response));
    }
}, Effect.scoped);
