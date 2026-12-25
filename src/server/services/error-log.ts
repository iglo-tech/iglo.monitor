import fs from "node:fs";
import path from "node:path";
import { format } from "node:util";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { redactAddresses } from "@/server/http-error-url";
import { printError } from "@/server/logger";
import { DataDirectory } from "@/server/services/data-directory";
import { logModule } from "@/server/services/logging";

const textOf = (error: unknown) =>
    error instanceof Error ? printError(error, format) : redactAddresses(format(error));

export class ErrorLogError extends Schema.TaggedError<ErrorLogError>()("ErrorLogError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** `error.log` in the data directory: unexpected errors with their time in UTC. */
export class ErrorLog extends Context.Service<
    ErrorLog,
    {
        readonly append: (error: unknown) => Effect.Effect<void, ErrorLogError>;
        /** For errors that are printed as well, so a file that cannot be written is only mentioned. */
        readonly record: (error: unknown) => Effect.Effect<void>;
    }
>()("iglo.monitor/services/ErrorLog") {
    static readonly layer = Layer.effect(
        ErrorLog,
        Effect.gen(function* () {
            const { paths } = yield* DataDirectory;
            const file = path.join(paths.dataDir, "error.log");

            const append = Effect.fn("ErrorLog.append")(function* (error: unknown) {
                const time = new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 19).replace("T", " ");
                yield* Effect.try({
                    try: () => fs.appendFileSync(file, `[${time}] ${textOf(error)}\n`),
                    catch: (cause) => new ErrorLogError({ message: "Cannot write to error.log", cause }),
                });
            });
            const record = (error: unknown) =>
                append(error).pipe(
                    Effect.catchTag("ErrorLogError", ({ message }) => Effect.logInfo(message)),
                    Effect.annotateLogs(logModule(""))
                );

            return { append, record };
        })
    );
}

/**
 * `record` for the handlers of unexpected errors, which are not Effect code. It never fails, because the handler
 * would get that failure as the next unexpected error, and it does not need the runtime, so it also works while the
 * process ends. The handler prints the error itself, so nothing is lost when the file and the logger both fail.
 */
export const makeRecordError = Effect.gen(function* () {
    const { record } = yield* ErrorLog;
    const run = Effect.runSyncExitWith(yield* Effect.context<never>());
    return (error: unknown) => {
        run(record(error));
    };
});
