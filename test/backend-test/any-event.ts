import type * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import {
    onNotice as onKnownNotice,
    onOpenRequest as onKnownOpenRequest,
    onRequest as onKnownRequest,
} from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

/**
 * The functions that register events, for events that only a test has. The server's own events are compared with
 * `src/wire/events.ts`, which does not know these.
 */

interface Socket {
    readonly userID: number | null;
    on(event: string, listener: (...args: Array<unknown>) => Promise<void>): void;
}

interface Refusal {
    readonly message: string;
}

interface Event<Args> {
    readonly event: string;
    readonly args: Args;
    readonly invalid?: string;
}

interface Request<Args, Sent, A, R> extends Event<Args> {
    readonly isLastOptional?: boolean;
    readonly refusal?: (refusal: Refusal) => { readonly ok: boolean };
    readonly afterReply?: (userID: number, args: Sent, result: A) => Effect.Effect<unknown, Refusal, R>;
}

type Arguments = Schema.Tuple<ReadonlyArray<Schema.Decoder<unknown>>>;

type OnRequest = <Args extends Arguments, A extends object, R>(
    runtime: SessionRuntime<R>,
    socket: Socket,
    definition: Request<Args, Args["Type"], A, R>,
    handle: (userID: number, args: Args["Type"]) => Effect.Effect<A, Refusal, R>
) => void;

type OnNotice = <Args extends Arguments, A, R>(
    runtime: SessionRuntime<R>,
    socket: Socket,
    definition: Event<Args> & { readonly module: string },
    handle: (userID: number, args: Args["Type"]) => Effect.Effect<A, Refusal, R>
) => void;

type OnOpenRequest = <R>(
    runtime: SessionRuntime<R>,
    socket: Socket,
    definition: { readonly event: string; readonly count: number },
    handle: (args: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, R>
) => void;

export const anyEvent = {
    onRequest: onKnownRequest as OnRequest,
    onNotice: onKnownNotice as OnNotice,
    onOpenRequest: onKnownOpenRequest as OnOpenRequest,
};
