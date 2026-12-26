import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { ConnectionData } from "@/server/bun-websocket-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { Realtime } from "@/server/realtime";
import { handleRequest } from "@/server/routers/request-handler";
import type { HandlerOptions } from "@/server/routers/request-handler";
import { FrontendFiles } from "@/server/services/frontend-files";
import { Pushes } from "@/server/services/pushes";

interface Parts {
    gate?: Layer.Layer<DatabaseMaintenance>;
    /** What the realtime service says about a request for a WebSocket. */
    accept?: (request: Request, peer: string) => Option.Option<ConnectionData>;
    /** Whether Bun can turn the request into a WebSocket. */
    upgrade?: (request: Request) => boolean;
    receive?: Pushes["Service"]["receive"];
    answerSnapshot?: HandlerOptions["answerSnapshot"];
}

/** The request handler of the server over a frontend with only a page. */
export function answerWith({ gate, accept, upgrade, receive, answerSnapshot }: Parts) {
    const services = Layer.mergeAll(
        gate ?? DatabaseMaintenance.layer,
        FrontendFiles.layerFrom(() => new Map([["index.html", import.meta.path]]), false),
        Layer.mock(Pushes, receive ? { receive } : {}),
        Layer.mock(Realtime, {
            adapter: new BunRealtimeAdapter(),
            accept: (request, peer) => Effect.sync(() => accept?.(request, peer) ?? Option.none()),
        })
    );
    const connections = {
        requestIP: () => ({ address: "192.0.2.1", family: "IPv4" as const, port: 1 }),
        upgrade: (request: Request) => upgrade?.(request) ?? false,
    };
    return (request: Request) =>
        handleRequest(request, connections, { disableFrameSameOrigin: false, answerSnapshot }).pipe(
            Effect.provide(services),
            Effect.runPromise
        );
}
