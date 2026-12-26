import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { BunRealtimeSocket, Connection, ConnectionData } from "@/server/bun-websocket-server";
import { clientAddress, limitedAddress } from "@/server/client-address";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { describeFailure } from "@/server/listener-failure";
import { findOverdue, findSurplus } from "@/server/login-places";
import type { Waiting } from "@/server/login-places";
import { isPiece } from "@/server/message-pieces";
import { SharedRateLimiter } from "@/server/rate-limiter";
import { AppConfig } from "@/server/services/app-config";
import { ErrorLog } from "@/server/services/error-log";
import { REQUEST_FAILED } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError } from "@/server/services/settings-store";

const WS_PATH = "/ws";

/** The events that must have the database for themselves. */
const maintenanceEvents = new Set(["clearEvents", "clearHeartbeats", "clearStatistics"]);

/** In bytes. A login needs less than this. A client that sends more before it is disconnected. */
const MAX_TOTAL_BEFORE_LOGIN = 256 * 1024;

/** For all connections of an address together. A page needs a few, also if many tabs log in again at once. */
const MESSAGES_BEFORE_LOGIN = { tokensPerInterval: 100, intervalMs: 10_000 };

/** In bytes. A longer message over the limit ends the connection instead of getting an error. */
const MAX_REFUSED_LENGTH = 4096;
const TOO_MANY_MESSAGES = "Too frequently, try again later.";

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

/** Takes one message from a limit, or returns false if there is none left. */
const take = (limiter: SharedRateLimiter, key: string) => {
    const now = performance.now();
    const bucket = limiter.bucketOf(key, now);
    return bucket.available(now) >= 1 && bucket.take(1, now) >= 0;
};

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
            const messagesBeforeLogin = new SharedRateLimiter(MESSAGES_BEFORE_LOGIN, 4096);
            let displaced = 0;
            let endedOverLimit = 0;

            const loginsOverLimit = new SharedRateLimiter(MESSAGES_BEFORE_LOGIN, 4096);
            const isOverLimit = ({ client }: Pick<Waiting, "client">) =>
                !take(messagesBeforeLogin, limitedAddress(client.conn.remoteAddress));

            /** Others can use up the limit of an address, but cannot make a token. So each session has a limit of its own. */
            const mayLogInByToken = ({ args }: ClientEvent) => {
                const [token] = Option.getOrElse(decodeArguments(args), () => []);
                const sessionID = adapter.sessionOf(token);
                return sessionID !== undefined && take(loginsOverLimit, sessionID);
            };

            const endOverdue = Effect.suspend(() => {
                const now = performance.now();
                const { toRenew, toEnd } = findOverdue(adapter.sockets.sockets.values(), now);
                toEnd.forEach((socket) => socket.terminate());
                for (const socket of toRenew) {
                    socket.hasToRenew = true;
                    socket.send({ type: "renew" });
                }
                const warnings = [
                    [displaced, "Too many connections without a login."],
                    [endedOverLimit, "Too many messages before a login."],
                ] as const;
                displaced = 0;
                endedOverLimit = 0;
                return Effect.forEach(
                    warnings.filter(([count]) => count > 0),
                    ([count, reason]) => Effect.logWarning(`${reason} Connections closed: ${count}`),
                    { discard: true }
                );
            }).pipe(Effect.annotateLogs(logModule("socket")));
            yield* Effect.forkScoped(Effect.repeat(endOverdue, Schedule.spaced("10 seconds")));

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
                        const surplus = findSurplus(adapter.sockets.sockets.values(), socket);
                        if (surplus !== undefined) {
                            displaced += 1;
                            surplus.displace();
                        }
                        if (surplus === socket) {
                            return Effect.void;
                        }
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
                        if (socket.isDisplaced) {
                            socket.terminate();
                            return;
                        }
                        if (!socket.connected) {
                            return;
                        }
                        const { userID, pieces } = socket;
                        if (userID === null) {
                            const length = Buffer.byteLength(message);
                            const wasOverLimit = socket.isOverLimit;
                            socket.isOverLimit = isOverLimit(socket);
                            if (socket.isOverLimit && (wasOverLimit || length > MAX_REFUSED_LENGTH)) {
                                endedOverLimit += 1;
                                socket.terminate();
                                return;
                            }
                            socket.lengthBeforeLogin += length;
                            if (isPiece(message) || socket.lengthBeforeLogin > MAX_TOTAL_BEFORE_LOGIN) {
                                yield* Effect.logWarning("A client sent too much before its login");
                                socket.terminate();
                                return;
                            }
                        } else {
                            socket.lengthBeforeLogin = 0;
                            socket.isOverLimit = false;
                        }
                        const fits = isPiece(message) ? pieces.accepts(message, userID) : !pieces.isOpen;
                        if (!fits) {
                            yield* Effect.logWarning("A client sent a message in pieces that do not fit together");
                            socket.terminate();
                            return;
                        }
                        const text = isPiece(message)
                            ? pieces.add(message, userID, performance.now())
                            : String(message);
                        if (text === undefined) {
                            return;
                        }
                        const decoded = decodeMessage(text);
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
                        if (socket.isOverLimit && event.event !== "loginByToken") {
                            socket.send({ type: "error", id: event.id, message: TOO_MANY_MESSAGES });
                            return;
                        }
                        // The page forgets a token that is refused, but tries it again with a new connection.
                        if (socket.isOverLimit && !mayLogInByToken(event)) {
                            endedOverLimit += 1;
                            socket.terminate();
                            return;
                        }
                        const work = run(socket, event);
                        const isMaintenance = userID !== null && maintenanceEvents.has(event.event);
                        const turn = isMaintenance ? gate.maintain(work) : gate.run(work);
                        socket.runningEvents += 1;
                        // A refusal waits for nothing, and nothing waits for it.
                        yield* (userID === null && socket.needsLogin(event.event) ? work : turn).pipe(
                            Effect.catchTag("ListenerError", (error) => {
                                socket.send({ type: "error", id: event.id, message: REQUEST_FAILED });
                                return Effect.logError(error.message);
                            }),
                            Effect.ensuring(
                                Effect.sync(() => {
                                    socket.runningEvents -= 1;
                                    // A page does not renew while it waits for a reply, so it is asked again after it.
                                    if (socket.hasToRenew) {
                                        socket.send({ type: "renew" });
                                    }
                                })
                            )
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
