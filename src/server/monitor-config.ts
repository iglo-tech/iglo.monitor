import * as Effect from "effect/Effect";
import {
    MAX_INTERVAL_SECOND,
    MAX_MONITOR_REDIRECTS,
    MAX_MONITOR_RETRIES,
    MIN_INTERVAL_SECOND,
    MIN_PROVIDER_TIMEOUT_SECOND,
    PING_COUNT_DEFAULT,
    PING_COUNT_MAX,
    PING_COUNT_MIN,
    PING_GLOBAL_TIMEOUT_DEFAULT,
    PING_GLOBAL_TIMEOUT_MAX,
    PING_GLOBAL_TIMEOUT_MIN,
    PING_PACKET_SIZE_DEFAULT,
    PING_PACKET_SIZE_MAX,
    PING_PACKET_SIZE_MIN,
    PING_PER_REQUEST_TIMEOUT_DEFAULT,
    PING_PER_REQUEST_TIMEOUT_MAX,
    PING_PER_REQUEST_TIMEOUT_MIN,
    RESPONSE_BODY_LENGTH_DEFAULT,
    RESPONSE_BODY_LENGTH_MAX,
} from "@/constants";
import { normalizeBoolean } from "@/db/schema/column-metadata";
import { parseJsonSetting } from "@/server/json-setting";
import type { MonitorColumn, MonitorValues, PlainMonitor, SavedValue, StoredMonitor } from "@/server/monitor-record";
import { errorMessage } from "@/server/services/error-message";
import { RequestRefused } from "@/server/socket-session";

/**
 * The numbers of a monitor. A save refuses those that are out of range. A check has to work with what an old version or
 * another program stored, so it uses the usual number instead.
 */

interface NumberSetting<Column extends MonitorColumn = MonitorColumn> {
    readonly column: Column;
    readonly min: number;
    readonly max: number;
    readonly usual: number;
    readonly error: string;
}

const between = ({ min, max }: { min: number; max: number }) => `must be an integer between ${min} and ${max}`;

const seconds = { min: MIN_INTERVAL_SECOND, max: MAX_INTERVAL_SECOND, usual: MIN_INTERVAL_SECOND };
const interval = { ...seconds, column: "interval", error: `Interval ${between(seconds)} seconds` } as const;
const retryInterval = {
    ...seconds,
    column: "retry_interval",
    error: `Retry interval ${between(seconds)} seconds`,
} as const;
const retries = { min: 0, max: MAX_MONITOR_RETRIES, usual: 0 };
const maxretries = { ...retries, column: "maxretries", error: `Retries ${between(retries)}` } as const;
const redirects = { min: 0, max: MAX_MONITOR_REDIRECTS, usual: 10 };
const maxredirects = { ...redirects, column: "maxredirects", error: `Max redirects ${between(redirects)}` } as const;
const length = { min: 0, max: RESPONSE_BODY_LENGTH_MAX, usual: RESPONSE_BODY_LENGTH_DEFAULT };
const responseMaxLength = {
    ...length,
    column: "response_max_length",
    error: `Response max length ${between(length)} bytes`,
} as const;
const ports = { min: 0, max: 65_535 };

const packetSize = { min: PING_PACKET_SIZE_MIN, max: PING_PACKET_SIZE_MAX, usual: PING_PACKET_SIZE_DEFAULT };
const perPing = {
    min: PING_PER_REQUEST_TIMEOUT_MIN,
    max: PING_PER_REQUEST_TIMEOUT_MAX,
    usual: PING_PER_REQUEST_TIMEOUT_DEFAULT,
};
const pings = { min: PING_COUNT_MIN, max: PING_COUNT_MAX, usual: PING_COUNT_DEFAULT };

type TypeColumn = "packet_size" | "ping_count" | "ping_per_request_timeout" | "screenshot_delay";

const pingSettings: ReadonlyArray<NumberSetting<TypeColumn>> = [
    { ...packetSize, column: "packet_size", error: `Packet size ${between(packetSize)}` },
    { ...perPing, column: "ping_per_request_timeout", error: `Per-ping timeout ${between(perPing)} seconds` },
    { ...pings, column: "ping_count", error: `Echo requests count ${between(pings)}` },
];
const browserSettings: ReadonlyArray<NumberSetting<TypeColumn>> = [
    {
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
        usual: 0,
        column: "screenshot_delay",
        error: "Screenshot delay must be a non-negative safe integer",
    },
];

/** The numbers that only this type uses. Other types keep them as they are. */
function settingsOf(type: SavedValue | undefined) {
    if (type === "ping") {
        return pingSettings;
    }
    return type === "real-browser" ? browserSettings : [];
}

const minTimeout = (type: SavedValue | undefined) => (type === "oracledb" ? 1 : MIN_PROVIDER_TIMEOUT_SECOND);
const isBlank = (value: SavedValue | undefined) =>
    value === null || value === undefined || (typeof value === "string" && value.trim() === "");
const isWithin = (number: number, { min, max }: { min: number; max: number }) => number >= min && number <= max;
const isWholeWithin = (number: number, range: { min: number; max: number }) =>
    Number.isInteger(number) && isWithin(number, range);

const refuse = (message: string) => Effect.fail(new RequestRefused({ message }));

/** Only a number, or text with one, counts as sent. */
const sentNumber = (value: SavedValue | undefined) =>
    typeof value === "number" || (typeof value === "string" && !isBlank(value)) ? Number(value) : Number.NaN;

const checkNumber = (monitor: MonitorValues, setting: NumberSetting) => {
    const number = sentNumber(monitor[setting.column]);
    return isWholeWithin(number, setting) ? Effect.succeed(number) : refuse(setting.error);
};

const checkJson = (value: SavedValue | undefined, problem: string) =>
    value
        ? Effect.try({
              try: () => {
                  parseJsonSetting(String(value));
              },
              catch: (error) => new RequestRefused({ message: `${problem}: ${errorMessage(error)}` }),
          })
        : Effect.void;

/** Checks a monitor before it is saved, and returns the columns that have to be stored as numbers. */
export const checkSettings = Effect.fnUntraced(function* (monitor: MonitorValues) {
    const { type } = monitor;
    const common = {
        interval: yield* checkNumber(monitor, interval),
        retry_interval: yield* checkNumber(monitor, retryInterval),
        maxretries: yield* checkNumber(monitor, maxretries),
    };
    const timeout = sentNumber(monitor.timeout);
    const timeouts = { min: minTimeout(type), max: MAX_INTERVAL_SECOND };
    if (timeout !== 0 && !isWithin(timeout, timeouts)) {
        const name = type === "oracledb" ? "Oracle timeout" : "Timeout";
        return yield* refuse(
            `${name} must be 0 or a finite number between ${timeouts.min} and ${timeouts.max} seconds`
        );
    }
    const http = {
        maxredirects: yield* checkNumber(monitor, maxredirects),
        response_max_length: yield* checkNumber(monitor, responseMaxLength),
    };
    const port = isBlank(monitor.port) ? null : sentNumber(monitor.port);
    if (port !== null && !isWholeWithin(port, ports)) {
        return yield* refuse(`Port ${between(ports)}`);
    }
    yield* checkJson(monitor.headers, "Headers must be valid JSON");

    const own: Partial<Record<TypeColumn, number>> = {};
    for (const setting of settingsOf(type)) {
        own[setting.column] = yield* checkNumber(monitor, setting);
    }
    const checked = { ...common, timeout, ...http, port, ...own };

    if (type === "ping" && timeout !== 0) {
        const wholeTimeout = Math.round(timeout);
        const range = {
            min: Math.max(PING_GLOBAL_TIMEOUT_MIN, own.ping_per_request_timeout ?? 0),
            max: PING_GLOBAL_TIMEOUT_MAX,
        };
        if (!isWithin(wholeTimeout, range)) {
            return yield* refuse(
                `Timeout must be between ${PING_GLOBAL_TIMEOUT_MIN} and ${PING_GLOBAL_TIMEOUT_MAX} seconds (default: ${PING_GLOBAL_TIMEOUT_DEFAULT})`
            );
        }
        return { ...checked, timeout: wholeTimeout };
    }
    // The page may take 0.8 of the interval, and the delay must not hold up the next check.
    for (const part of [0.8, 0.5]) {
        const longest = common.interval * 1000 * part;
        if (own.screenshot_delay !== undefined && own.screenshot_delay >= longest) {
            return yield* refuse(`Screenshot delay must be less than ${longest}ms (${part} × interval)`);
        }
    }
    if (type === "system-service" && String(monitor.system_service_name ?? "").startsWith("-")) {
        return yield* refuse("Service name must not start with a dash");
    }
    if (type === "mongodb") {
        yield* checkJson(monitor.database_query, "Invalid JSON in database query");
    }
    return checked;
});

const usableNumber = (monitor: MonitorValues, setting: NumberSetting, usual = setting.usual) => {
    const number = Number(monitor[setting.column]);
    return isWholeWithin(number, setting) ? number : usual;
};

/** How long a check may take, in seconds. */
export function usableTimeout(monitor: MonitorValues) {
    const min = minTimeout(monitor.type);
    const timeout = Number(monitor.timeout);
    return isWithin(timeout, { min, max: MAX_INTERVAL_SECOND })
        ? timeout
        : Math.max(min, usableNumber(monitor, interval) * 0.8);
}

/** The numbers that a check uses, all of them in range. */
export function usableSettings(monitor: MonitorValues) {
    const usableInterval = usableNumber(monitor, interval);
    const port = isBlank(monitor.port) ? Number.NaN : Number(monitor.port);
    const own: Partial<Record<TypeColumn, number>> = Object.fromEntries(
        settingsOf(monitor.type).map((setting) => [setting.column, usableNumber(monitor, setting)])
    );
    return {
        interval: usableInterval,
        retry_interval: usableNumber(monitor, retryInterval, usableInterval),
        maxretries: usableNumber(monitor, maxretries),
        timeout: usableTimeout(monitor),
        maxredirects: usableNumber(monitor, maxredirects),
        response_max_length: usableNumber(monitor, responseMaxLength),
        port: isWholeWithin(port, ports) ? port : null,
        ...own,
    };
}

/** Reads a stored monitor for its checks. */
export const plainMonitor = (stored: StoredMonitor): PlainMonitor => ({
    ...stored,
    ...usableSettings(stored),
    name: stored.name === null ? null : String(stored.name),
    type: String(stored.type),
    user_id: typeof stored.user_id === "number" ? stored.user_id : null,
    active: stored.active === 1,
    cache_bust: normalizeBoolean(stored.cache_bust),
    domain_expiry_notification: normalizeBoolean(stored.domain_expiry_notification),
    expiry_notification: normalizeBoolean(stored.expiry_notification),
    gamedig_given_port_only: normalizeBoolean(stored.gamedig_given_port_only),
    grpc_enable_tls: normalizeBoolean(stored.grpc_enable_tls),
    ignore_tls: normalizeBoolean(stored.ignore_tls),
    invert_keyword: normalizeBoolean(stored.invert_keyword),
    kafka_producer_allow_auto_topic_creation: normalizeBoolean(stored.kafka_producer_allow_auto_topic_creation),
    kafka_producer_ssl: normalizeBoolean(stored.kafka_producer_ssl),
    ping_numeric: normalizeBoolean(stored.ping_numeric),
    retry_only_on_status_code_failure: normalizeBoolean(stored.retry_only_on_status_code_failure),
    save_error_response: normalizeBoolean(stored.save_error_response),
    save_response: normalizeBoolean(stored.save_response),
    upside_down: normalizeBoolean(stored.upside_down),
    ws_ignore_sec_websocket_accept_header: normalizeBoolean(stored.ws_ignore_sec_websocket_accept_header),
});
