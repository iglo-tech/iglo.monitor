import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { CheckError } from "@/server/connection-error";
import { HttpClientError } from "@/server/http-client";
import { errorMessage } from "@/server/services/error-message";

interface HttpProxy {
    protocol: string;
    host: string;
    port: number;
    auth: boolean;
    username: string | null;
    password: string | null;
}

/** With a proxy, only the proxy is looked up and connected to from here, so these errors are about it. */
const UNREACHABLE = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "ETIMEDOUT"]);

/** The error to show for a request that never got past the proxy, or the error itself. */
export function describeProxyFailure(error: unknown) {
    if (!(error instanceof Error && "code" in error) || error instanceof HttpClientError) {
        return error;
    }
    if (typeof error.code === "string" && UNREACHABLE.has(error.code)) {
        return new CheckError(`The proxy cannot be reached (${error.code})`);
    }
    // The error repeats what the proxy answered.
    if (error.code === "ERR_PROXY_TUNNEL") {
        const status = "status" in error && typeof error.status === "number" ? ` (HTTP ${error.status})` : "";
        return new CheckError(`The proxy refused the connection${status}`);
    }
    return error;
}

/** Why there is no tunnel. The cause is a `CheckError`, or the error of the request. */
export class TunnelFailed extends Schema.TaggedError<TunnelFailed>()("TunnelFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const failed = (cause: unknown) => new TunnelFailed({ message: errorMessage(cause), cause });

function requestTunnel(proxy: HttpProxy, target: string) {
    const headers: http.OutgoingHttpHeaders = { Host: target };
    if (proxy.auth) {
        const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
        headers["Proxy-Authorization"] = `Basic ${credentials}`;
    }
    return (proxy.protocol === "https" ? https : http).request({
        host: proxy.host,
        port: proxy.port,
        method: "CONNECT",
        path: target,
        headers,
        agent: false,
        // Otherwise the certificate of the proxy is checked for the name in the `Host` header, which is the target.
        servername: isIP(proxy.host) ? "" : proxy.host,
    });
}

const answerTo = (request: http.ClientRequest) =>
    Effect.callback<Socket, TunnelFailed>((resume, signal) => {
        const fail = (cause: unknown) => resume(Effect.fail(failed(cause)));
        const refuse = (status = 0) => fail(new CheckError(`The proxy refused the connection (HTTP ${status})`));
        request.once("connect", (response, socket: Socket) => {
            // Whoever uses the tunnel notices when it closes.
            socket.on("error", () => socket.destroy());
            const status = response.statusCode ?? 0;
            if (status >= 200 && status < 300) {
                if (signal.aborted) {
                    socket.destroy();
                } else {
                    resume(Effect.succeed(socket));
                }
            } else {
                refuse(status);
                socket.destroy();
            }
        });
        request.once("response", (response) => refuse(response.statusCode));
        request.on("error", (error) => fail(describeProxyFailure(error)));
        request.end();
    });

/**
 * Connects to a host, given with its port, through an HTTP or HTTPS proxy. The tunnel belongs to the caller's scope and
 * is closed when the scope ends; an interruption ends the request as well.
 */
export const openProxyTunnel = (proxy: HttpProxy, target: string, timeoutMs: number) =>
    Effect.acquireRelease(
        Effect.acquireUseRelease(
            Effect.try({ try: () => requestTunnel(proxy, target), catch: failed }),
            answerTo,
            (request, exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => request.destroy()))
        ).pipe(
            Effect.timeoutOrElse({
                duration: Math.max(0, timeoutMs),
                orElse: () => Effect.fail(failed(new CheckError("The proxy did not answer in time"))),
            })
        ),
        (tunnel) => Effect.sync(() => tunnel.destroy()),
        { interruptible: true }
    );
