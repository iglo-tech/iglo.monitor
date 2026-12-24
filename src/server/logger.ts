import dayjs from "dayjs";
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
    /** Also true when the list hides nothing. */
    readonly hasHideList: boolean;
    readonly printTimings: boolean;
}

/** `IGLO_MONITOR_HIDE_LOG` is a list such as `info_db,debug_monitor`. */
function readHidden(list: string) {
    const hidden: Record<string, Array<string>> & LogSettings["hidden"] = { info: [], warn: [], error: [], debug: [] };
    for (const entry of list.toLowerCase().split(",")) {
        const separator = entry.indexOf("_");
        if (separator !== -1) {
            // An unknown level stops the server, see #305.
            hidden[entry.slice(0, separator)].push(entry.slice(separator + 1));
        }
    }
    return hidden;
}

export const readLogSettings = (env: Record<string, string | undefined>): LogSettings => ({
    showDebug: isDev,
    isJson: env.IGLO_MONITOR_LOG_FORMAT === "json",
    hidden: readHidden(env.IGLO_MONITOR_HIDE_LOG ?? ""),
    hasHideList: Boolean(env.IGLO_MONITOR_HIDE_LOG),
    printTimings: isDev && env.TIMELOGGER === "1",
});

function toText(value: unknown) {
    if (typeof value === "string") {
        return value;
    }
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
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
            console.log(JSON.stringify({ time, module, level, msg: parts.map(toText).join(" ") }));
            return;
        }
        console[level](
            `${level === "debug" ? GRAY : CYAN}${time}${RESET}`,
            `[${MODULE_COLORS[intHash(module, MODULE_COLORS.length)]}${module}${RESET}]`,
            `${LEVEL_COLORS[level]}${level.toUpperCase()}:${RESET}`,
            ...parts
        );
    };
}

// oxlint-disable-next-line iglo/no-process-env -- The first lines are printed before the services exist.
export const logSettings = readLogSettings(process.env);
export const writeLog = makeWriteLog(logSettings);
/** For a line that `IGLO_MONITOR_HIDE_LOG` must not hide, such as the reason why the server did not start. */
export const writeAlways = makeWriteLog({ ...logSettings, hidden: readHidden("") });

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
