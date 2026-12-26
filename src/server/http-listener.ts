import type { Server } from "bun";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import type { ConnectionData } from "@/server/bun-websocket-server";
import type { DatabaseMaintenance } from "@/server/database-maintenance";
import { finishReplies } from "@/server/http-replies";
import { ListenerTls } from "@/server/listener-tls";
import { log } from "@/server/logger";
import { Realtime } from "@/server/realtime";
import { handleRequest } from "@/server/routers/request-handler";
import type { HandlerOptions } from "@/server/routers/request-handler";
import { logServerUrls } from "@/server/server-urls";
import { AppConfig } from "@/server/services/app-config";
import type { FrontendFiles } from "@/server/services/frontend-files";
import { logModule } from "@/server/services/logging";
import type { Pushes } from "@/server/services/pushes";
import { MAX_MESSAGE_LENGTH } from "@/util/message-limit";

type RequestServices = DatabaseMaintenance | FrontendFiles | Pushes | Realtime;

/** The port of the server, for HTTP and WebSocket. The steps of the shutdown decide when it closes. */
export class HttpListener extends Context.Service<
    HttpListener,
    {
        /** Listens and logs the addresses. If the port cannot be used, it is a defect with the error of Bun. */
        listen(answerSnapshot?: HandlerOptions["answerSnapshot"]): Effect.Effect<void>;
        /** See `finishReplies`. */
        finish(finishWork: () => PromiseLike<void>): Effect.Effect<boolean>;
        /** Closes the connections that are left. */
        readonly close: Effect.Effect<void>;
    }
>()("iglo.monitor/HttpListener") {
    static readonly layer = Layer.effect(
        HttpListener,
        Effect.gen(function* () {
            const { hostname, port, disableFrameSameOrigin } = yield* AppConfig;
            const { options: tls } = yield* ListenerTls;
            const realtime = yield* Realtime;
            const fibers = yield* FiberSet.make();
            const fork = yield* FiberSet.runtime(fibers)<RequestServices>();
            const run = yield* FiberSet.runtimePromise(fibers)<RequestServices>();
            let httpServer: Server<ConnectionData> | undefined;

            const serve = (options: HandlerOptions) =>
                Bun.serve<ConnectionData>({
                    ...(hostname !== undefined && { hostname }),
                    port,
                    ...(tls !== undefined && { tls }),
                    fetch: (request, connections) => run(handleRequest(request, connections, options)),
                    websocket: {
                        maxPayloadLength: MAX_MESSAGE_LENGTH,
                        open: (ws) => void fork(realtime.open(ws)),
                        message: (ws, message) => void fork(realtime.receive(ws, message)),
                        close: (ws) => realtime.adapter.remove(ws),
                    },
                    error(error) {
                        log.error("server", `Bun.serve request failed: ${error.message}`);
                        return new Response("Internal Server Error", { status: 500 });
                    },
                });

            return HttpListener.of({
                listen: Effect.fn("HttpListener.listen")(
                    function* (answerSnapshot: HandlerOptions["answerSnapshot"]) {
                        const listening = yield* Effect.sync(() => serve({ disableFrameSameOrigin, answerSnapshot }));
                        httpServer = listening;
                        yield* logServerUrls({
                            port: listening.port ?? port,
                            hostname,
                            isHTTPS: tls !== undefined,
                        });
                    },
                    Effect.annotateLogs(logModule("server"))
                ),
                finish: (finishWork) => Effect.suspend(() => finishReplies(httpServer, finishWork)),
                close: Effect.sync(() => {
                    void httpServer?.stop(true);
                }),
            });
        })
    );
}
