import type { Server } from "bun";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { redirectResponse, textResponse } from "@/server/bun-response";
import type { ConnectionData } from "@/server/bun-websocket-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { Realtime } from "@/server/realtime";
import { handleApiRequest } from "@/server/routers/api-router";
import { handleFrontendRequest } from "@/server/routers/frontend-router";

export interface HandlerOptions {
    readonly disableFrameSameOrigin: boolean;
    /** Answers the snapshot routes of the browser tests, or null for any other request. Only in development. */
    readonly answerSnapshot?: ((request: Request) => Promise<Response> | Response | null) | undefined;
}

type Connections = Pick<Server<ConnectionData>, "requestIP" | "upgrade">;

/**
 * Bun gives a request without a usable host name only its path as URL. HTTP/1.0 allows a request without any host name,
 * and some health checks send one. Null if there is a host name that cannot be used. Bun knows the address of a client
 * only by the request that it gave, not by a copy.
 */
function withUsableURL(request: Request) {
    if (URL.canParse(request.url)) {
        return request;
    }
    return request.headers.has("host") ? null : new Request(`http://localhost${request.url}`, request);
}

const upgrade = Effect.fnUntraced(function* (
    request: Request,
    received: Request,
    connections: Connections,
    options: HandlerOptions
) {
    const peer = connections.requestIP(received)?.address ?? "";
    const data = Option.getOrUndefined(yield* Realtime.use((realtime) => realtime.accept(request, peer)));
    // A WebSocket needs a host name.
    if (data && request === received && connections.upgrade(request, { data })) {
        return undefined;
    }
    return textResponse("WebSocket upgrade rejected.", { ...options, status: 403 });
});

const answer = Effect.fnUntraced(function* (request: Request, options: HandlerOptions) {
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (isRead && new URL(request.url).pathname === "/") {
        return redirectResponse("/dashboard", options);
    }
    return (
        (yield* handleApiRequest(request, options)) ??
        (yield* handleFrontendRequest(request, options)) ??
        textResponse("Not found.", { ...options, status: 404 })
    );
});

/** Answers a request that Bun received. Undefined if it became a WebSocket. */
export const handleRequest = Effect.fnUntraced(function* (
    received: Request,
    connections: Connections,
    options: HandlerOptions
) {
    const request = withUsableURL(received);
    if (request === null) {
        return textResponse("The request has no usable host name.", { ...options, status: 400 });
    }
    const { answerSnapshot } = options;
    if (answerSnapshot !== undefined) {
        // Outside the gate, because it waits for the requests that are inside.
        const snapshotResponse = yield* Effect.promise(async () => answerSnapshot(request));
        if (snapshotResponse !== null) {
            return snapshotResponse;
        }
    }
    const isUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
    const gate = yield* DatabaseMaintenance;
    // Uninterruptible, because what has started has to end before the database closes.
    return isUpgrade
        ? yield* gate.run(Effect.uninterruptible(upgrade(request, received, connections, options)))
        : yield* gate.run(Effect.uninterruptible(answer(request, options)));
});
