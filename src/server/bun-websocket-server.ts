import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ServerWebSocket } from "bun";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describeFailure } from "@/server/listener-failure";
import { MessagePieces } from "@/server/message-pieces";
import type { ServerEventName, ServerEvents } from "@/wire/events";
import type { MatchesArguments } from "@/wire/matches";

/** What the server knows about a client from the request that opened its connection. */
export interface ConnectionData {
    headers: Record<string, string>;
    remoteAddress: string;
    socket?: BunRealtimeSocket;
}

export type Connection = Pick<ServerWebSocket<ConnectionData>, "data" | "readyState" | "send" | "close" | "terminate">;

/** The ID of an account, or the name of a group of clients. `null` is no room. */
type Room = number | string | null;

type Frame =
    | { type: "event"; event: string; args: ReadonlyArray<unknown> }
    | { type: "reply"; id: unknown; args: ReadonlyArray<unknown> }
    | { type: "error"; id?: unknown; message: string }
    /** Asks the page to open a new connection and close this one. */
    | { type: "renew" };

/** The name of an event, if its data is what the page expects in `src/wire/events.ts`. Nothing of this is left at run time. */
export type EventCheck<Name extends ServerEventName, Sent extends ReadonlyArray<unknown>> =
    MatchesArguments<ServerEvents[Name], Sent> extends true ? Name : Name & { readonly differsFromWireEvents: Name };

/** Something that events for the page can be sent to. */
export interface Emitter {
    emit<Name extends ServerEventName, const Sent extends ReadonlyArray<unknown>>(
        event: EventCheck<Name, Sent>,
        ...args: Sent
    ): void;
}

type Listener = Parameters<EventEmitter["on"]>[1];

/** A listener for clients that are logged in. `refuse` runs instead for all others, and must not wait for anything. */
interface GuardedListener extends Listener {
    readonly refuse: Listener;
}

type Registered = ReturnType<EventEmitter["listeners"]>[number];

const isGuarded = (listener: Registered): listener is GuardedListener => "refuse" in listener;

/** Its message goes to the log, so it has nothing in it that the client sent. */
export class ListenerError extends Schema.TaggedError<ListenerError>()("ListenerError", {
    message: Schema.String,
}) {}

/** A client. The events that it sends go to the listeners that the handlers register with `on`. */
export class BunRealtimeSocket extends EventEmitter {
    readonly id: string = randomUUID();
    readonly rooms = new Set<Room>([this.id]);
    readonly ws: Connection;
    readonly client;
    readonly #adapter: BunRealtimeAdapter;

    sessionID: string | null = null;
    pendingTwoFASecret: string | null = null;
    twoFAVerified = false;
    twoFAVerifiedSecret: string | null = null;
    /** How many bytes the client has sent since it connected or was last logged in. */
    lengthBeforeLogin = 0;
    /** Whether its last message before a login was one too many. */
    isOverLimit = false;
    /** How many events of the client are not done yet. */
    runningEvents = 0;
    hasToRenew = false;
    readonly pieces = new MessagePieces();
    #userID: number | null = null;
    #withoutLoginSince = performance.now();
    #isDisplaced = false;

    constructor(adapter: BunRealtimeAdapter, ws: Connection) {
        super();
        this.#adapter = adapter;
        this.ws = ws;
        const { remoteAddress, headers } = ws.data;
        this.client = { conn: { remoteAddress, request: { headers } } };
    }

    get userID() {
        return this.#userID;
    }

    set userID(userID: number | null) {
        if (userID === this.#userID) {
            return;
        }
        this.#userID = userID;
        this.#withoutLoginSince = performance.now();
        this.hasToRenew = false;
    }

    /** When the client connected or was last logged out. */
    get withoutLoginSince() {
        return this.#withoutLoginSince;
    }

    /** Whether the client can still get a reply. It is false as soon as either side closes the connection. */
    get connected(): boolean {
        return !this.#isDisplaced && this.ws.readyState === WebSocket.OPEN;
    }

    send(frame: Frame) {
        if (this.connected) {
            this.ws.send(JSON.stringify(frame));
        }
    }

    /** Registers a listener for an event that the client sends. */
    override on(event: string, listener: (...args: Array<never>) => void | Promise<void>) {
        return super.on(event, listener as Listener);
    }

    /** Sends an event to the client. */
    override emit<Name extends ServerEventName, const Sent extends ReadonlyArray<unknown>>(
        event: EventCheck<Name, Sent>,
        ...args: Sent
    ) {
        this.send({ type: "event", event, args });
        return true;
    }

    /** Whether the event does nothing without a login except to refuse it. */
    needsLogin(event: string) {
        const listeners = this.listeners(event);
        return listeners.length > 0 && listeners.every(isGuarded);
    }

    /**
     * Runs the listeners of an event that the client sent. Whether it is logged in counts from this call, also if the
     * work starts later. A listener cannot be stopped, so an interruption waits for it.
     */
    dispatch(event: string, args: ReadonlyArray<unknown>) {
        const isLoggedIn = this.userID !== null;
        // The listeners exist once the connection is prepared, which can be after this call.
        return Effect.suspend(() =>
            Effect.forEach(
                this.listeners(event),
                (listener) =>
                    Effect.tryPromise({
                        try: async () => {
                            const isRefused = !isLoggedIn && isGuarded(listener);
                            await (isRefused ? listener.refuse : listener).apply(this, args);
                        },
                        catch: (cause) =>
                            new ListenerError({
                                message: `The event ${event} failed: ${describeFailure(cause)}`,
                            }),
                    }),
                { concurrency: "unbounded", discard: true }
            )
        ).pipe(Effect.uninterruptible);
    }

    /** Runs the listeners of `disconnect`. */
    disconnected() {
        super.emit("disconnect");
    }

    /** Only an open connection can be in a room. */
    join(room: Room) {
        if (this.#adapter.sockets.sockets.has(this.id)) {
            this.rooms.add(room);
            this.#adapter.join(this, room);
        }
    }

    leave(room: Room) {
        this.rooms.delete(room);
        this.#adapter.leave(this, room);
    }

    disconnect() {
        this.ws.close();
    }

    /** Ends the connection at once, without waiting for the client. */
    terminate() {
        this.ws.terminate();
    }

    /**
     * Takes the place of the connection for a new one. It gets nothing more, but closes only after the new connections
     * that Bun has at hand. Otherwise clients that connect again at once keep Bun there.
     */
    displace() {
        this.#isDisplaced = true;
        setTimeout(() => this.terminate(), 0);
    }

    get isDisplaced() {
        return this.#isDisplaced;
    }
}

/** The connected clients and their rooms. */
export class BunRealtimeAdapter {
    readonly sockets = { sockets: new Map<string, BunRealtimeSocket>() };
    readonly #rooms = new Map<Room, Set<BunRealtimeSocket>>();
    /** Only rooms with a client in them. */
    readonly rooms: ReadonlyMap<Room, ReadonlySet<BunRealtimeSocket>> = this.#rooms;

    /** Registers the handlers of a new client and tells it whether it has to log in. */
    initialize: (socket: BunRealtimeSocket) => PromiseLike<void> | void = () => {};

    /** The session in a login token, if this server made the token. It is only read from the token. */
    sessionOf: (token: unknown) => string | undefined = () => undefined;

    /** `emit` sends an event to every client in the room. */
    to(room: Room): Emitter {
        return {
            emit: <Name extends ServerEventName, const Sent extends ReadonlyArray<unknown>>(
                event: EventCheck<Name, Sent>,
                ...args: Sent
            ) => {
                for (const socket of this.#rooms.get(room) ?? []) {
                    socket.emit<Name, Sent>(event, ...args);
                }
            },
        };
    }

    join(socket: BunRealtimeSocket, room: Room) {
        const members = this.#rooms.get(room) ?? new Set();
        this.#rooms.set(room, members.add(socket));
    }

    leave(socket: BunRealtimeSocket, room: Room) {
        const members = this.#rooms.get(room);
        members?.delete(socket);
        if (members?.size === 0) {
            this.#rooms.delete(room);
        }
    }

    add(ws: Connection) {
        const socket = new BunRealtimeSocket(this, ws);
        ws.data.socket = socket;
        this.sockets.sockets.set(socket.id, socket);
        this.join(socket, socket.id);
        return socket;
    }

    remove(ws: Connection) {
        const { socket } = ws.data;
        if (!socket) {
            return;
        }
        for (const room of socket.rooms) {
            socket.leave(room);
        }
        this.sockets.sockets.delete(socket.id);
        socket.pieces.clear();
        socket.disconnected();
    }

    /** Sends what is still queued for each client, then closes the connection. Does not wait for the client. */
    disconnectAll() {
        for (const { ws } of this.sockets.sockets.values()) {
            ws.close(1001);
        }
    }
}
