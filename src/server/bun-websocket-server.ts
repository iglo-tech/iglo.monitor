import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ServerWebSocket } from "bun";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describeFailure } from "@/server/listener-failure";
import type { ServerEventName, ServerEvents } from "@/wire/events";
import type { MatchesArguments } from "@/wire/matches";

/** What the server knows about a client from the request that opened its connection. */
export interface ConnectionData {
    headers: Record<string, string>;
    remoteAddress: string;
    socket?: BunRealtimeSocket;
}

export type Connection = Pick<ServerWebSocket<ConnectionData>, "data" | "readyState" | "send" | "close">;

/** The ID of an account, or the name of a group of clients. `null` is no room. */
type Room = number | string | null;

type Frame =
    | { type: "event"; event: string; args: ReadonlyArray<unknown> }
    | { type: "reply"; id: unknown; args: ReadonlyArray<unknown> }
    | { type: "error"; id?: unknown; message: string };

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

    userID: number | null = null;
    sessionID: string | null = null;
    pendingTwoFASecret: string | null = null;
    twoFAVerified = false;
    twoFAVerifiedSecret: string | null = null;
    /** How many bytes the client has sent since it connected or was last logged in. */
    lengthBeforeLogin = 0;

    constructor(adapter: BunRealtimeAdapter, ws: Connection) {
        super();
        this.#adapter = adapter;
        this.ws = ws;
        const { remoteAddress, headers } = ws.data;
        this.client = { conn: { remoteAddress, request: { headers } } };
    }

    /** Whether the client can still get a reply. It is false as soon as either side closes the connection. */
    get connected(): boolean {
        return this.ws.readyState === WebSocket.OPEN;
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

    /**
     * Runs the listeners of an event that the client sent. A listener cannot be stopped, so an interruption waits for
     * it.
     */
    dispatch(event: string, args: ReadonlyArray<unknown>) {
        // The listeners exist once the connection is prepared, which can be after this call.
        return Effect.suspend(() =>
            Effect.forEach(
                this.listeners(event),
                (listener) =>
                    Effect.tryPromise({
                        try: async () => {
                            await listener.apply(this, args);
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
}

/** The connected clients and their rooms. */
export class BunRealtimeAdapter {
    readonly sockets = { sockets: new Map<string, BunRealtimeSocket>() };
    readonly #rooms = new Map<Room, Set<BunRealtimeSocket>>();
    /** Only rooms with a client in them. */
    readonly rooms: ReadonlyMap<Room, ReadonlySet<BunRealtimeSocket>> = this.#rooms;

    /** Registers the handlers of a new client and tells it whether it has to log in. */
    initialize: (socket: BunRealtimeSocket) => PromiseLike<void> | void = () => {};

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
        socket.disconnected();
    }

    /** Sends what is still queued for each client, then closes the connection. Does not wait for the client. */
    disconnectAll() {
        for (const { ws } of this.sockets.sockets.values()) {
            ws.close(1001);
        }
    }
}
