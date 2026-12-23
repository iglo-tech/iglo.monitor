import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import type { LogLevel } from "effect/LogLevel";
import { log } from "@/server/logger";
import { isDev } from "@/server/runtime-flags";

const MODULE = "module";

/** Names the module in every log line of an effect: `Effect.annotateLogs(logModule("clearOldData"))`. */
export const logModule = (name: string) => ({ [MODULE]: name });

function legacyLevel(level: LogLevel) {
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

const legacyLogger = Logger.make<unknown, void>(({ cause, fiber, logLevel, message }) => {
    const module = fiber.getRef(References.CurrentLogAnnotations)[MODULE];
    const parts: Array<unknown> = Array.isArray(message) ? message.slice() : [message];
    if (cause.reasons.length > 0) {
        parts.push(Cause.pretty(cause));
    }
    log.log(typeof module === "string" ? module : "server", legacyLevel(logLevel), ...parts);
});

/** Sends `Effect.log*` to the existing logger, so both kinds of code share one format, one level, and one hide list. */
export const layerLogging = Layer.merge(
    Logger.layer([legacyLogger]),
    Layer.succeed(References.MinimumLogLevel, isDev ? "Debug" : "Info")
);
