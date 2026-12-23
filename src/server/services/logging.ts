import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import type { LogLevel } from "effect/LogLevel";
import { writeLog } from "@/server/logger";
import type { WriteLog } from "@/server/logger";
import { isDev } from "@/server/runtime-flags";

const MODULE = "module";

/** Names the module in every log line of an effect: `Effect.annotateLogs(logModule("clearOldData"))`. */
export const logModule = (name: string) => ({ [MODULE]: name });

function outputLevel(level: LogLevel) {
    switch (level) {
        case "Fatal":
        case "Error":
            return "error";
        case "Warn":
            return "warn";
        case "Debug":
        case "Trace":
            return "debug";
        default:
            return "info";
    }
}

const makeLogger = (write: WriteLog) =>
    Logger.make<unknown, void>(({ cause, fiber, logLevel, message }) => {
        const module = fiber.getRef(References.CurrentLogAnnotations)[MODULE];
        const parts: Array<unknown> = Array.isArray(message) ? message.slice() : [message];
        if (cause.reasons.length > 0) {
            parts.push(Cause.pretty(cause));
        }
        write(typeof module === "string" ? module : "server", outputLevel(logLevel), ...parts);
    });

/** Prints `Effect.log*` with this function. */
export const layerLoggingWith = (write: WriteLog) =>
    Layer.merge(Logger.layer([makeLogger(write)]), Layer.succeed(References.MinimumLogLevel, isDev ? "Debug" : "Info"));

/** `Effect.log*` and the `log` of older modules share one output: its format, level and hide list. */
export const layerLogging = layerLoggingWith(writeLog);
