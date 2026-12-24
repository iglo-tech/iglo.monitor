import { inspect } from "node:util";
import dayjs from "dayjs";
import { CheckError } from "@/server/connection-error";
import { redactAddresses } from "@/server/http-error-url";
import { isDev } from "@/server/runtime-flags";
import { intHash } from "@/util/int-hash";

const RESET = "\u001B[0m";
const CYAN = "\u001B[36m";
const GRAY = "\u001B[90m";
const LEVEL_COLORS = { info: CYAN, warn: "\u001B[33m", error: "\u001B[31m", debug: GRAY };
const MODULE_COLORS = [36, 32, "38;5;119", 34, "38;5;117", 35, "38;5;208", "38;5;141", "38;5;130", "38;5;219"].map(
    (code) => `\u001B[${code}m`
);

export type LogLevel = keyof typeof LEVEL_COLORS;
export type WriteLog = (module: string, level: LogLevel, ...parts: Array<unknown>) => void;

export interface LogSettings {
    readonly showDebug: boolean;
    readonly isJson: boolean;
    /** The modules, in lower case, that each level leaves out. */
    readonly hidden: Record<LogLevel, Array<string>>;
    /** The entries of the list that name no level and module. */
    readonly ignored: Array<string>;
    /** Also true when the list hides nothing. */
    readonly hasHideList: boolean;
    readonly printTimings: boolean;
}

const isLevel = (text: string): text is LogLevel => Object.hasOwn(LEVEL_COLORS, text);

/** `IGLO_MONITOR_HIDE_LOG` is a list such as `info_db,debug_monitor`. */
function readHideList(list: string) {
    const hidden: LogSettings["hidden"] = { info: [], warn: [], error: [], debug: [] };
    const ignored: Array<string> = [];
    for (const entry of list.split(",").map((part) => part.trim())) {
        const [level = "", ...module] = entry.toLowerCase().split("_");
        if (isLevel(level) && module.length > 0) {
            hidden[level].push(module.join("_"));
        } else if (entry !== "") {
            ignored.push(entry);
        }
    }
    return { hidden, ignored };
}

export const readLogSettings = (env: Record<string, string | undefined>): LogSettings => ({
    showDebug: isDev,
    isJson: env.IGLO_MONITOR_LOG_FORMAT === "json",
    ...readHideList(env.IGLO_MONITOR_HIDE_LOG ?? ""),
    hasHideList: Boolean(env.IGLO_MONITOR_HIDE_LOG),
    printTimings: isDev && env.TIMELOGGER === "1",
});

function stackOf(error: Error) {
    if (error instanceof CheckError) {
        return error.logText;
    }
    const { name, message, stack = "" } = error;
    return stack.includes(message) && stack !== "" ? stack : `${name}: ${message}\n${stack}`.trimEnd();
}

/** An error with its causes and, for an `AggregateError`, its errors. */
function withCauses(error: Error) {
    const related = new Set<unknown>([error]);
    for (const item of related) {
        if (item instanceof Error) {
            const errors: Array<unknown> = item instanceof AggregateError ? item.errors : [];
            for (const cause of [item.cause, ...errors].filter((value) => value !== undefined && value !== null)) {
                related.add(cause);
            }
        }
    }
    return Array.from(related);
}

/** The stacks of an error and its causes. Other fields are left out. */
const errorToText = (error: Error) =>
    withCauses(error)
        .map((item) => (item instanceof Error ? stackOf(item) : toText(item)))
        .join("\n[cause]: ");

function toText(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }
    try {
        return value instanceof Error
            ? errorToText(value)
            : JSON.stringify(value, (_key, item: unknown) => (item instanceof Error ? errorToText(item) : item));
    } catch {
        return String(value);
    }
}

/** What the console gets in the text format. An object looks as the console itself prints it. */
function toPrinted(value: unknown) {
    if (typeof value !== "object" || value === null) {
        return typeof value === "string" ? redactAddresses(value) : value;
    }
    // Bun prints the raw message of a `CheckError` that is a cause.
    const print =
        value instanceof Error && withCauses(value).some((item) => item instanceof CheckError) ? inspect : Bun.inspect;
    return redactAddresses(print(value, { colors: Bun.enableANSIColors }));
}

export function makeWriteLog({ showDebug, isJson, hidden }: LogSettings): WriteLog {
    return (name, level, ...parts) => {
        if ((level === "debug" && !showDebug) || hidden[level].includes(name.toLowerCase())) {
            return;
        }
        const module = name.toUpperCase();
        // The timezone plugin is loaded, and its default set, while the server starts.
        const time = dayjs.tz ? dayjs.tz(new Date()).format() : dayjs().format();

        if (isJson) {
            // oxlint-disable-next-line no-console -- The logger prints here.
            console.log(JSON.stringify({ time, module, level, msg: redactAddresses(parts.map(toText).join(" ")) }));
            return;
        }
        console[level](
            `${level === "debug" ? GRAY : CYAN}${time}${RESET}`,
            `[${MODULE_COLORS[intHash(module, MODULE_COLORS.length)]}${module}${RESET}]`,
            `${LEVEL_COLORS[level]}${level.toUpperCase()}:${RESET}`,
            ...parts.map(toPrinted)
        );
    };
}

// oxlint-disable-next-line iglo/no-process-env -- The first lines are printed before the services exist.
export const logSettings = readLogSettings(process.env);
export const writeLog = makeWriteLog(logSettings);
/** For a line that `IGLO_MONITOR_HIDE_LOG` must not hide: an unexpected error, or why the server did not start. */
export const writeAlways = makeWriteLog({ ...logSettings, ...readHideList("") });

/** The logger of the modules that are not rewritten yet. Effect code uses `Effect.log*`. */
export const log = {
    info: (module: string, ...parts: Array<unknown>) => writeLog(module, "info", ...parts),
    warn: (module: string, ...parts: Array<unknown>) => writeLog(module, "warn", ...parts),
    error: (module: string, ...parts: Array<unknown>) => writeLog(module, "error", ...parts),
    debug: (module: string, ...parts: Array<unknown>) => writeLog(module, "debug", ...parts),
};

if (logSettings.hasHideList) {
    log.debug("server", "IGLO_MONITOR_HIDE_LOG is set");
    log.debug("server", logSettings.hidden);
}
if (logSettings.ignored.length > 0) {
    log.warn(
        "server",
        `IGLO_MONITOR_HIDE_LOG: ignored ${logSettings.ignored.join(", ")}. An entry is info, warn, error or debug, then _ and a module, such as info_db.`
    );
}
