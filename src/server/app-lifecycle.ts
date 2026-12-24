import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import type { Teardown } from "effect/Runtime";
import { log, writeAlways } from "@/server/logger";
import { DataDirectoryError } from "@/server/services/data-directory";
import { ConfigurationError, failWithoutErrorLog } from "@/server/start-failure";

class ServerStartError extends Schema.TaggedError<ServerStartError>()("ServerStartError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

export interface ServerPhases {
    /** Resolves when the server listens. A failure stops the process. */
    start: () => Promise<void>;
    /**
     * Work that follows once the server listens. A failure is reported and the server keeps running. `stopping` aborts
     * before `stop` begins, which does not wait for this work, so nothing may be started after that.
     */
    afterStart: (stopping: AbortSignal) => Promise<void>;
    stop: () => Promise<void>;
    reportError: (error: unknown) => void;
}

const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 };

function onSignal(listener: (signal: string, exitCode: number) => void) {
    for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
        process.once(signal, () => listener(signal, exitCode));
    }
}

// Effect turns a failure into a defect when a finalizer fails after it.
const isConfigurationFailure = <E>(reason: Cause.Reason<E>) =>
    (Cause.isFailReason(reason) && reason.error instanceof ConfigurationError) ||
    (Cause.isDieReason(reason) && reason.defect instanceof ConfigurationError);

// The only place that sees every failure, also one that follows an interruption or comes from a
// finalizer. A stop requested by a signal is a success, not exit code 130.
const teardown: Teardown = (exit, onExit) => {
    if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
        // Last, because closing the database can still fail.
        log.info("server", "Graceful shutdown successful!");
        onExit(0);
        return;
    }
    // The reason of the other ones has been printed.
    const reasons = exit.cause.reasons.filter((reason) => !isConfigurationFailure(reason));
    if (reasons.length > 0) {
        writeAlways("server", "error", `Stopped by a failure\n${Cause.pretty(Cause.fromReasons(reasons))}`);
    }
    onExit(1);
};

const exitOnSignal = () => onSignal((_signal, exitCode) => process.exit(exitCode));

/** Without a data directory there is no `error.log`. Every other failure of a service has been recorded. */
const reportMissingServices = <E>(error: E): Effect.Effect<never, ConfigurationError | E> =>
    error instanceof DataDirectoryError ? failWithoutErrorLog(error) : Effect.fail(error);

const runServer = ({ start, afterStart, stop, reportError }: ServerPhases, exitOnNextSignal: Effect.Effect<void>) => {
    const run = (phase: (stopping: AbortSignal) => Promise<void>, message: string) =>
        Effect.tryPromise({
            try: phase,
            catch: (cause) => new ServerStartError({ message, cause }),
        }).pipe(
            // Reported at once, because stopping takes a while.
            Effect.tapError(({ cause }) => Effect.sync(() => reportError(cause)))
        );

    return Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.andThen(exitOnNextSignal, Effect.promise(stop)));
        // Not acquireRelease: starting many monitors takes a while, and a signal must not wait for it.
        yield* run(start, "The server did not start");
        yield* Effect.ignore(run(afterStart, "The server listens but did not start all of its work"));
        return yield* Effect.never;
    }).pipe(Effect.scoped);
};

/**
 * Runs the server until SIGINT or SIGTERM: builds the services, starts the server, and on a signal or
 * a failed start stops the server first and the services it uses after it. Call it before anything uses the
 * services, so that a signal is handled in the same way from the beginning, also while the database is upgraded.
 * `phases` resolves once the parts of the server that are not services exist.
 */
export function runApp<R, E>(runtime: ManagedRuntime.ManagedRuntime<R, E>, phases: Promise<ServerPhases>) {
    let stopRequested = false;
    // Before `runMain` adds its own listeners, because its stop can end the process at once.
    onSignal((signal) => {
        stopRequested = true;
        log.info("server", `Called signal: ${signal}`);
    });
    let isCleaningUp = false;
    const exitOnNextSignal = Effect.sync(() => {
        if (isCleaningUp) {
            return;
        }
        isCleaningUp = true;
        // A failed start stops the server without a signal. The first one must not cut that short.
        if (stopRequested) {
            exitOnSignal();
        } else {
            onSignal(exitOnSignal);
        }
    });
    BunRuntime.runMain(
        runtime.contextEffect.pipe(
            Effect.catch(reportMissingServices),
            Effect.flatMap((context) =>
                Effect.promise(() => phases).pipe(
                    Effect.flatMap((serverPhases) => runServer(serverPhases, exitOnNextSignal)),
                    Effect.provideContext(context)
                )
            ),
            Effect.ensuring(Effect.andThen(exitOnNextSignal, runtime.disposeEffect))
        ),
        { disableErrorReporting: true, teardown }
    );
}
