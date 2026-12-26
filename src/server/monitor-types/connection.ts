import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { CheckError } from "@/server/connection-error";
import { CheckFailed } from "@/server/monitor-types/check";
import { errorMessage } from "@/server/services/error-message";

/** A driver ends at the timeout with a message of its own. Only one that does not is ended this much later. */
const GRACE_MS = 1000;

interface Driver<Connection> {
    /** The name in the message for a driver that does not end at the timeout. */
    readonly name: string;
    /** Prepares a connection. It must not wait, because a stop cannot end it. */
    readonly open: Effect.Effect<Connection, CheckFailed>;
    /** Says goodbye to the server. Without it, the connection is always cut. */
    readonly close?: (connection: Connection) => Effect.Effect<unknown, CheckFailed>;
    /** Ends the connection at once, also while it is being made or after it was closed. */
    readonly cut: (connection: Connection) => void;
}

export const failed = (cause: unknown) => new CheckFailed({ message: errorMessage(cause), cause });

/** The code that a driver gives an error. */
export const errorCode = (error: unknown) =>
    error instanceof Error && "code" in error ? String(error.code) : undefined;

/** A call of a driver. Its error stays as it is, because `describeConnectionError` needs it. */
export const attempt = <A>(call: (signal: AbortSignal) => PromiseLike<A>) =>
    Effect.tryPromise({ try: call, catch: failed });

/**
 * Asks a server over a connection. After an answer or a failure the connection is closed, and after an interruption or
 * the limit it is cut.
 */
export const withConnection = <Connection, A>(
    { name, open, close, cut }: Driver<Connection>,
    timeoutMs: number,
    ask: (connection: Connection) => Effect.Effect<A, CheckFailed>
): Effect.Effect<A, CheckFailed, Scope.Scope> =>
    Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + timeoutMs + GRACE_MS;
        const connection = yield* Effect.acquireRelease(open, (opened) => Effect.sync(() => cut(opened)));
        const answer = yield* ask(connection).pipe(
            Effect.timeoutOrElse({
                duration: timeoutMs + GRACE_MS,
                orElse: () => Effect.fail(failed(new CheckError(`${name} monitor timed out`))),
            }),
            Effect.result
        );
        if (close !== undefined) {
            const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
            yield* close(connection).pipe(Effect.timeoutOption(remaining), Effect.ignore);
        }
        return yield* Effect.fromResult(answer);
    });

/** Fails if there is no time left, and otherwise gives `use` the milliseconds until `deadline`. */
export const withRemaining = <A>(
    name: string,
    deadline: number,
    use: (remaining: number) => Effect.Effect<A, CheckFailed>
): Effect.Effect<A, CheckFailed> =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
        now < deadline ? use(deadline - now) : Effect.fail(failed(new CheckError(`${name} monitor timed out`)))
    );
