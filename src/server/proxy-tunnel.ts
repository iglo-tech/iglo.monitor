import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import { CheckError } from "@/server/connection-error";
import { HttpClientError } from "@/server/http-client";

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

/**
 * Connects to a host, given with its port, through an HTTP or HTTPS proxy. The signal ends the request, and also a
 * tunnel that is already there.
 */
export function openProxyTunnel(proxy: HttpProxy, target: string, timeoutMs: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<Socket>();
    const headers: http.OutgoingHttpHeaders = { Host: target };
    if (proxy.auth) {
        const credentials = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
        headers["Proxy-Authorization"] = `Basic ${credentials}`;
    }
    const request = (proxy.protocol === "https" ? https : http).request({
        host: proxy.host,
        port: proxy.port,
        method: "CONNECT",
        path: target,
        headers,
        agent: false,
        // Otherwise the certificate of the proxy is checked for the name in the `Host` header, which is the target.
        servername: isIP(proxy.host) ? "" : proxy.host,
    });
    const refuse = (status = 0) => {
        reject(new CheckError(`The proxy refused the connection (HTTP ${status})`));
        request.destroy();
    };
    const timer = setTimeout(() => {
        reject(new CheckError("The proxy did not answer in time"));
        request.destroy();
    }, timeoutMs);
    let tunnel: Socket | undefined;
    signal?.addEventListener(
        "abort",
        () => {
            reject(new CheckError("The request for a tunnel was given up"));
            request.destroy();
            tunnel?.destroy();
        },
        { once: true }
    );
    request.once("connect", (response, socket: Socket) => {
        tunnel = socket;
        // Whoever uses the tunnel notices when it closes.
        socket.on("error", () => socket.destroy());
        const status = response.statusCode ?? 0;
        if (status >= 200 && status < 300) {
            resolve(socket);
        } else {
            refuse(status);
            socket.destroy();
        }
    });
    request.once("response", (response) => refuse(response.statusCode));
    request.on("error", (error) => reject(describeProxyFailure(error)));
    request.end();
    return promise.finally(() => clearTimeout(timer));
}
