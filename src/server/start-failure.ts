import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { ListenerTlsError } from "@/server/listener-tls";
import { writeAlways } from "@/server/logger";
import type { DataDirectoryError } from "@/server/services/data-directory";
import type { DatabaseOpenError } from "@/server/services/database-connection";
import { ErrorLog } from "@/server/services/error-log";
import type { FrontendFilesError } from "@/server/services/frontend-files";
import { logModule } from "@/server/services/logging";

/** The owner has to change an option or a directory, so the reason is enough. Its message says what is wrong. */
export class ConfigurationError extends Schema.TaggedError<ConfigurationError>()("ConfigurationError", {
    message: Schema.String,
}) {}

/**
 * Prints the reason at once, because a signal can cut the rest short. A defect, because a signal while the services
 * are closed would replace an error.
 */
const failConfiguration = ({ message }: Error) =>
    Effect.andThen(
        Effect.sync(() => writeAlways("server", "error", `The server did not start: ${message}`)),
        Effect.die(new ConfigurationError({ message }))
    );

const printDetails = (error: Error) => Effect.sync(() => writeAlways("server", "error", error));

/** For a problem with the data directory itself, where there is no `error.log` yet. */
export const failWithoutErrorLog = (error: DataDirectoryError) =>
    Effect.andThen(printDetails(error), failConfiguration(error));

/** The details go to `error.log`, or to the console when the data directory is the problem. */
const recordConfigurationError = (error: ListenerTlsError | DataDirectoryError) =>
    ErrorLog.use(({ append }) => append(error)).pipe(
        Effect.catchTag("ErrorLogError", ({ message }) => Effect.andThen(Effect.logInfo(message), printDetails(error))),
        Effect.annotateLogs(logModule("")),
        Effect.andThen(failConfiguration(error))
    );

/** Writes why these services could not be built to `error.log`. Without them the server does not start. */
export const recordStartFailure = <A, R>(
    services: Layer.Layer<A, DatabaseOpenError | FrontendFilesError | ListenerTlsError | DataDirectoryError, R>
) =>
    services.pipe(
        Layer.catchTag(["ListenerTlsError", "DataDirectoryError"], (error) =>
            Layer.unwrap<unknown, never, never, never, ErrorLog>(recordConfigurationError(error))
        ),
        Layer.tapCause((cause) => {
            const failure = Cause.squash(cause);
            return failure instanceof ConfigurationError || Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : ErrorLog.use(({ record }) => record(failure));
        })
    );
