import * as BunRuntime from "@effect/platform-bun/BunRuntime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import type { Teardown } from "effect/Runtime";
import { ListenerTlsError } from "@/server/listener-tls";
import { log, writeAlways } from "@/server/logger";
import { DataDirectoryError } from "@/server/services/data-directory";
import { ErrorLog } from "@/server/services/error-log";
import { logModule } from "@/server/services/logging";

class ServerStartError extends Schema.TaggedError<ServerStartError>()("ServerStartError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** The owner has to change an option or a directory, so the reason is enough. Its message says what is wrong. */
class ConfigurationError extends Schema.TaggedError<ConfigurationError>()("ConfigurationError", {
    message: Schema.String,
}) {}

export interface ServerPhases {
    /** Resolves when the server listens. A failure stops the process. */
    start: () => Promise<void>;
    /** Work that follows once the server listens. A failure is reported and the server keeps running. */
    afterStart: () => Promise<void>;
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
        onExit(0);
        return;
    }
    // `failConfiguration` has printed the other ones.
    const reasons = exit.cause.reasons.filter((reason) => !isConfigurationFailure(reason));
    if (reasons.length > 0) {
        log.error("server", `Stopped by a failure\n${Cause.pretty(Cause.fromReasons(reasons))}`);
    }
    onExit(1);
};

const exitOnNextSignal = Effect.sync(() => onSignal((_signal, exitCode) => process.exit(exitCode)));

const isConfigurationProblem = <E>(error: E): error is E & (ListenerTlsError | DataDirectoryError) =>
    error instanceof ListenerTlsError || error instanceof DataDirectoryError;

/** Prints the reason at once, because stopping takes a while and a signal can cut it short. */
const failConfiguration = ({ message }: Error) =>
    Effect.andThen(
        Effect.sync(() => writeAlways("server", "error", `The server did not start: ${message}`)),
        Effect.fail(new ConfigurationError({ message }))
    );

const printDetails = (error: Error) =>
    // oxlint-disable-next-line no-console -- The JSON format prints an error as {}, see #306.
    Effect.sync(() => console.error(error));

/** The details go to `error.log`, or to the console when the data directory is the problem. */
const recordConfigurationError = (error: ListenerTlsError | DataDirectoryError) =>
    ErrorLog.use(({ append }) => append(error)).pipe(
        Effect.catchTag("ErrorLogError", ({ message }) => Effect.andThen(Effect.logInfo(message), printDetails(error))),
        Effect.annotateLogs(logModule("")),
        Effect.andThen(failConfiguration(error))
    );

/** Without the services there is no `error.log`. */
const failWithoutServices = <E>(error: E): Effect.Effect<never, ConfigurationError | E> =>
    isConfigurationProblem(error) ? Effect.andThen(printDetails(error), failConfiguration(error)) : Effect.fail(error);

const runServer = ({ start, afterStart, stop, reportError }: ServerPhases) => {
    const run = (phase: () => Promise<void>, message: string) =>
        Effect.tryPromise({
            try: phase,
            catch: (cause) => (isConfigurationProblem(cause) ? cause : new ServerStartError({ message, cause })),
        }).pipe(
            // Reported at once, because stopping takes a while.
            Effect.tapErrorTag("ServerStartError", ({ cause }) => Effect.sync(() => reportError(cause))),
            Effect.catchTags({
                ListenerTlsError: recordConfigurationError,
                DataDirectoryError: recordConfigurationError,
            })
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
 * services, so that a signal is handled in the same way from the beginning. `phases` resolves once the parts of
 * the server that are not services exist.
 */
export function runApp<R, E>(runtime: ManagedRuntime.ManagedRuntime<R | ErrorLog, E>, phases: Promise<ServerPhases>) {
    // Before `runMain` adds its own listeners, because its stop can end the process at once.
    onSignal((signal) => log.info("server", `Called signal: ${signal}`));
    BunRuntime.runMain(
        runtime.contextEffect.pipe(
            Effect.catch(failWithoutServices),
            Effect.flatMap((context) =>
                Effect.promise(() => phases).pipe(Effect.flatMap(runServer), Effect.provideContext(context))
            ),
            Effect.ensuring(Effect.andThen(exitOnNextSignal, runtime.disposeEffect))
        ),
        { disableErrorReporting: true, teardown }
    );
}
