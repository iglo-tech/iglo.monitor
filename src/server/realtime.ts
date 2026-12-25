import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { BunRealtimeSocket, Connection, ConnectionData } from "@/server/bun-websocket-server";
import { clientAddress } from "@/server/client-address";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { describeFailure } from "@/server/listener-failure";
import { AppConfig } from "@/server/services/app-config";
import { ErrorLog } from "@/server/services/error-log";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError } from "@/server/services/settings-store";

const WS_PATH = "/ws";

/** The events that must have the database for themselves. */
const maintenanceEvents = new Set(["clearEvents", "clearHeartbeats", "clearStatistics"]);

/** What a client gets if an event fails without a reply. The server log says why. */
const LISTENER_FAILED = "The server could not process the request. See the server log for details.";

/** In bytes. A login needs less than this. A client that sends more before it is disconnected. */
const MAX_LENGTH_BEFORE_LOGIN = 64 * 1024;
const MAX_TOTAL_BEFORE_LOGIN = 256 * 1024;

const Message = Schema.fromJsonString(Schema.Unknown);
const MessageID = Schema.Union([Schema.String, Schema.Finite]);
const ClientEvent = Schema.Struct({
    type: Schema.Literal("event"),
    event: Schema.String,
    args: Schema.optional(Schema.Unknown),
    id: Schema.optional(MessageID),
});
type ClientEvent = typeof ClientEvent.Type;
const Identified = Schema.Struct({ id: Schema.optional(MessageID) });

const decodeMessage = Schema.decodeUnknownOption(Message);
const decodeEvent = Schema.decodeUnknownOption(ClientEvent);
const decodeArguments = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown));
const decodeID = Schema.decodeUnknownOption(Identified);

const run = (socket: BunRealtimeSocket, { event, args, id }: ClientEvent) => {
    const values = [...Option.getOrElse(decodeArguments(args), () => [])];
    if (id) {
        values.push((...reply: ReadonlyArray<unknown>) => socket.send({ type: "reply", id, args: reply }));
    }
    return socket.dispatch(event, values);
};

/** The WebSocket connections of the browsers. */
export class Realtime extends Context.Service<
    Realtime,
    {
        /** For the modules that send events to clients. */
        readonly adapter: BunRealtimeAdapter;
        /** Decides whether a request may open a connection. */
        accept(request: Request, peer: string): Effect.Effect<Option.Option<ConnectionData>, SettingsError>;
        open(ws: Connection): Effect.Effect<void>;
        /** Runs the event that a client sent. It never fails: the client gets a reply or an error. */
        receive(ws: Connection, message: string | Buffer): Effect.Effect<void>;
    }
>()("iglo.monitor/Realtime") {
    static readonly layer = Layer.effect(
        Realtime,
        Effect.gen(function* () {
            const config = yield* AppConfig;
            const settings = yield* SettingsStore;
            const gate = yield* DatabaseMaintenance;
            const errorLog = yield* ErrorLog;
            const adapter = new BunRealtimeAdapter();

            const isOwnOrigin = Effect.fnUntraced(
                function* (headers: Headers, address: string, trustsProxy: boolean) {
                    const origin = headers.get("origin");
                    if (config.bypassWebSocketOriginCheck || !origin) {
                        return true;
                    }
                    if (!URL.canParse(origin)) {
                        yield* Effect.logError(`Invalid origin url (${origin}), IP: ${address}`);
                        return false;
                    }
                    const { host: originHost } = new URL(origin);
                    const host = headers.get("host");
                    if (host === originHost || (trustsProxy && headers.get("x-forwarded-for") === originHost)) {
                        return true;
                    }
                    yield* Effect.logError(`Origin (${origin}) does not match host (${host}), IP: ${address}`);
                    return false;
                },
                Effect.annotateLogs(logModule("auth"))
            );

            return Realtime.of({
                adapter,
                accept: Effect.fn("Realtime.accept")(
                    function* (request: Request, peer: string) {
                        if (new URL(request.url).pathname !== WS_PATH) {
                            return Option.none();
                        }
                        const headers = Object.fromEntries(request.headers);
                        const trustsProxy = Boolean(yield* settings.read("trustProxy"));
                        const remoteAddress = clientAddress(peer, headers, trustsProxy);
                        yield* Effect.logInfo(`New websocket connection, IP = ${remoteAddress}`);
                        const isAllowed = yield* isOwnOrigin(request.headers, remoteAddress, trustsProxy);
                        return isAllowed ? Option.some({ headers, remoteAddress }) : Option.none();
                    },
                    Effect.annotateLogs(logModule("socket"))
                ),
                open: Effect.fn("Realtime.open")((ws: Connection) =>
                    Effect.suspend(() => {
                        const socket = adapter.add(ws);
                        const initialize = Effect.promise(async () => adapter.initialize(socket));
                        return gate.run(Effect.uninterruptible(initialize));
                    }).pipe(
                        Effect.tapCause((cause) => Effect.logError("A new connection failed", cause)),
                        Effect.ignoreCause,
                        Effect.annotateLogs(logModule("socket"))
                    )
                ),
                receive: Effect.fnUntraced(
                    function* (ws: Connection, message: string | Buffer) {
                        const { socket } = ws.data;
                        if (!socket) {
                            return;
                        }
                        // Messages that arrived before the connection was closed still come here.
                        if (!socket.connected) {
                            return;
                        }
                        if (socket.userID === null) {
                            const length = Buffer.byteLength(message);
                            socket.lengthBeforeLogin += length;
                            if (length > MAX_LENGTH_BEFORE_LOGIN || socket.lengthBeforeLogin > MAX_TOTAL_BEFORE_LOGIN) {
                                yield* Effect.logWarning("A client sent too much before its login");
                                socket.disconnect();
                                return;
                            }
                        } else {
                            socket.lengthBeforeLogin = 0;
                        }
                        const decoded = decodeMessage(String(message));
                        if (Option.isNone(decoded)) {
                            socket.send({ type: "error", message: "Invalid JSON WebSocket message" });
                            return;
                        }
                        const event = Option.getOrUndefined(decodeEvent(decoded.value));
                        if (event === undefined) {
                            const id = Option.getOrUndefined(decodeID(decoded.value))?.id;
                            socket.send({ type: "error", id, message: "Invalid WebSocket message envelope" });
                            return;
                        }
                        const work = run(socket, event);
                        yield* (maintenanceEvents.has(event.event) ? gate.maintain(work) : gate.run(work)).pipe(
                            Effect.catchTag("ListenerError", (error) => {
                                socket.send({ type: "error", id: event.id, message: LISTENER_FAILED });
                                return Effect.logError(error.message);
                            })
                        );
                    },
                    Effect.catchDefect((defect) => {
                        const line = `A message failed unexpectedly: ${describeFailure(defect)}`;
                        return Effect.andThen(Effect.logError(line), errorLog.record(line));
                    }),
                    Effect.annotateLogs(logModule("socket"))
                ),
            });
        })
    );
}
