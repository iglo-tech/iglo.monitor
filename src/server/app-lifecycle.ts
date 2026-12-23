import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import type { Teardown } from "effect/Runtime";
import { log } from "@/server/logger";

class ServerStartError extends Schema.TaggedError<ServerStartError>()("ServerStartError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

interface AppLifecycle<R, E> {
    runtime: ManagedRuntime.ManagedRuntime<R, E>;
    /** Resolves when the server listens. A failure stops the process. */
    start: () => Promise<void>;
    /** Work that follows once the server listens. A failure is reported and the server keeps running. */
    afterStart: () => Promise<void>;
    stop: () => Promise<void>;
    reportError: (error: unknown) => void;
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

const onSignal = (listener: (signal: string, exitCode: number) => void) =>
    Effect.sync(() => {
        for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
            process.once(signal, () => listener(signal, exitCode));
        }
    });

/**
 * Disposes the services and ends the process with code 0 when a signal comes before `runApp` handles signals.
 * Returns a function that removes the listeners.
 */
export function exitOnEarlySignal(dispose: () => Promise<void>) {
    const listeners = Object.keys(SIGNAL_EXIT_CODES).map((signal) => {
        const listener = () => {
            log.info("server", `Called signal: ${signal}`);
            void dispose().finally(() => process.exit(0));
        };
        process.once(signal, listener);
        return { signal, listener };
    });
    return () => {
        for (const { signal, listener } of listeners) {
            process.off(signal, listener);
        }
    };
}

// The only place that sees every failure, also one that follows an interruption or comes from a
// finalizer. A stop requested by a signal is a success, not exit code 130.
const teardown: Teardown = (exit, onExit) => {
    if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
        onExit(0);
    } else {
        log.error("server", `Stopped by a failure\n${Cause.pretty(exit.cause)}`);
        onExit(1);
    }
};

/**
 * Runs the server until SIGINT or SIGTERM: builds the services, starts the server, and on a signal or
 * a failed start stops the server first and the services it uses after it.
 */
export function runApp<R, E>({ runtime, start, afterStart, stop, reportError }: AppLifecycle<R, E>) {
    const run = (phase: () => Promise<void>, message: string) =>
        Effect.tryPromise({ try: phase, catch: (cause) => new ServerStartError({ message, cause }) }).pipe(
            // Reported at once, because stopping takes a while.
            Effect.tapError(({ cause }) => Effect.sync(() => reportError(cause)))
        );

    const app = Effect.gen(function* () {
        yield* onSignal((signal) => log.info("server", `Called signal: ${signal}`));
        yield* Effect.addFinalizer(() =>
            onSignal((_signal, exitCode) => process.exit(exitCode)).pipe(Effect.andThen(Effect.promise(stop)))
        );
        // Not acquireRelease: starting many monitors takes a while, and a signal must not wait for it.
        yield* run(start, "The server did not start");
        yield* Effect.ignore(run(afterStart, "The server listens but did not start all of its work"));
        return yield* Effect.never;
    }).pipe(Effect.scoped);

    BunRuntime.runMain(
        Effect.flatMap(runtime.contextEffect, (context) => Effect.provideContext(app, context)).pipe(
            Effect.ensuring(runtime.disposeEffect)
        ),
        { disableErrorReporting: true, teardown }
    );
}
