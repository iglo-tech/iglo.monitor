import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import type { Teardown } from "effect/Runtime";

class ServerStartError extends Schema.TaggedError<ServerStartError>()("ServerStartError", {
    cause: Schema.Defect(),
}) {}

interface AppLifecycle<R, E> {
    runtime: ManagedRuntime.ManagedRuntime<R, E>;
    start: () => Promise<void>;
    stop: () => Promise<void>;
    onStartError: (error: unknown) => void;
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

const exitOnSecondSignal = Effect.sync(() => {
    for (const [signal, code] of Object.entries(SIGNAL_EXIT_CODES)) {
        process.once(signal, () => process.exit(code));
    }
});

// A stop requested by a signal is a success, not exit code 130.
const teardown: Teardown = (exit, onExit) => {
    onExit(Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause) ? 0 : 1);
};

/**
 * Runs the server until SIGINT or SIGTERM: builds the services, starts the server, and on a signal
 * stops the server first and the services it uses after it.
 */
export function runApp<R, E>({ runtime, start, stop, onStartError }: AppLifecycle<R, E>) {
    const app = Effect.gen(function* () {
        // Logged here because runMain does not report a failure that follows an interruption.
        yield* Effect.addFinalizer(() =>
            exitOnSecondSignal.pipe(
                Effect.andThen(Effect.promise(stop)),
                Effect.tapCause((cause) => Effect.logError("Shutdown failed", cause))
            )
        );
        // Not acquireRelease: starting many monitors takes a while, and a signal must not wait for it.
        // A server that failed to start keeps running, as it did before the Effect runtime (#245).
        yield* Effect.tryPromise({ try: start, catch: (cause) => new ServerStartError({ cause }) }).pipe(
            Effect.catchTag("ServerStartError", ({ cause }) => Effect.sync(() => onStartError(cause)))
        );
        return yield* Effect.never;
    }).pipe(Effect.scoped);

    BunRuntime.runMain(
        Effect.flatMap(runtime.contextEffect, (context) => Effect.provideContext(app, context)).pipe(
            Effect.ensuring(runtime.disposeEffect)
        ),
        { teardown }
    );
}
