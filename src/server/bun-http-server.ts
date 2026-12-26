// @ts-nocheck
"use strict";

import * as Option from "effect/Option";
import { log } from "@/server/logger";
import { Realtime } from "@/server/realtime";
import { printServerUrls } from "@/server/server-urls";
import type { AppRuntime } from "@/server/app-runtime";
import type { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import type { SnapshotRoutes } from "@/server/snapshot-routes";
import { handleApiRequest } from "@/server/routers/api-router";
import { handleFrontendRequest } from "@/server/routers/frontend-router";
import { redirectResponse, textResponse } from "@/server/bun-response";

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

interface HandlerOptions {
    databaseMaintenance: Pick<DatabaseMaintenanceCoordinator, "run">;
    appRuntime: AppRuntime;
    disableFrameSameOrigin: boolean;
    /** Only in development. */
    answerSnapshot?: SnapshotRoutes;
}

function createBunFetchHandler({
    databaseMaintenance,
    appRuntime,
    disableFrameSameOrigin,
    answerSnapshot,
}: HandlerOptions) {
    const fetch = async function (request, received, bunServer) {
        const url = new URL(request.url);

        if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const peer = bunServer.requestIP(received)?.address ?? "";
            const data = Option.getOrUndefined(
                await appRuntime.runPromise(Realtime.use((realtime) => realtime.accept(request, peer)))
            );
            // A WebSocket needs a host name.
            if (data && request === received && bunServer.upgrade(request, { data })) {
                return undefined;
            }
            return textResponse("WebSocket upgrade rejected.", {
                status: 403,
                disableFrameSameOrigin,
            });
        }

        if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/") {
            return redirectResponse("/dashboard", { disableFrameSameOrigin });
        }

        const apiResponse = await handleApiRequest(request, {
            runtime: appRuntime,
            disableFrameSameOrigin,
        });
        if (apiResponse) {
            return apiResponse;
        }

        const frontendResponse = await handleFrontendRequest(request, { runtime: appRuntime, disableFrameSameOrigin });
        if (frontendResponse) {
            return frontendResponse;
        }

        return textResponse("Not found.", { status: 404, disableFrameSameOrigin });
    };

    return async function gatedFetch(received, bunServer) {
        const request = withUsableURL(received);
        if (request === null) {
            return textResponse("The request has no usable host name.", { status: 400, disableFrameSameOrigin });
        }
        // Outside the gate, because it waits for the requests that are inside.
        const snapshotResponse = answerSnapshot === undefined ? null : await answerSnapshot(request);
        if (snapshotResponse) {
            return snapshotResponse;
        }

        return databaseMaintenance.run(() => fetch(request, received, bunServer));
    };
}

function listenWithBunServe({ server, hostname, port, tls, ...options }) {
    const { appRuntime } = options;
    const bunServer = Bun.serve({
        hostname,
        port,
        tls,
        fetch: createBunFetchHandler(options),
        websocket: {
            open(ws) {
                appRuntime.runFork(Realtime.use((realtime) => realtime.open(ws)));
            },
            message(ws, message) {
                appRuntime.runFork(Realtime.use((realtime) => realtime.receive(ws, message)));
            },
            close(ws) {
                server.io.remove(ws);
            },
        },
        error(error) {
            log.error("server", "Bun.serve request failed: " + error.message);
            return new Response("Internal Server Error", { status: 500 });
        },
    });

    server.bunHttpServer = bunServer;
    printServerUrls("server", bunServer.port, hostname, tls !== undefined);
    return bunServer;
}

export { createBunFetchHandler, listenWithBunServe };
