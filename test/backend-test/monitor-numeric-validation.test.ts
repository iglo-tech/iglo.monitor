import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
    MAX_INTERVAL_SECOND,
    PING_COUNT_MAX,
    PING_PACKET_SIZE_MAX,
    PING_PER_REQUEST_TIMEOUT_MAX,
    RESPONSE_BODY_LENGTH_MAX,
} from "@/constants";
import { checkSettings, usableSettings, usableTimeout } from "@/server/monitor-config";
import type { MonitorColumn, MonitorValues } from "@/server/monitor-record";

const TIMEOUT_ERROR = `Timeout must be 0 or a finite number between 0.1 and ${MAX_INTERVAL_SECOND} seconds`;
const MAX_MONITOR_RETRIES = 100;
const MAX_MONITOR_REDIRECTS = 100;

const monitor = (changes: MonitorValues = {}): MonitorValues => ({
    type: "http",
    interval: 60,
    retry_interval: 20,
    maxretries: 0,
    timeout: 1,
    maxredirects: 10,
    response_max_length: 1024,
    port: null,
    ...changes,
});

const checked = (changes: MonitorValues) => Effect.runSync(checkSettings(monitor(changes)));

/** Values that no setting takes, with those that are wrong only for this one. */
const wrong = (...values: Array<string | number>) => [
    "",
    "bogus",
    Number.NaN,
    Infinity,
    -Infinity,
    -1,
    1.5,
    null,
    undefined,
    true,
    ...values,
];

function expectRefused(column: MonitorColumn, values: ReturnType<typeof wrong>, message: string, others = {}) {
    for (const value of values) {
        expect(() => checked({ ...others, [column]: value }), `${column}=${String(value)}`).toThrow(message);
    }
}

describe("a save", () => {
    test("turns text into numbers", () => {
        const sent = {
            interval: "60",
            retry_interval: "20",
            maxretries: "2",
            timeout: "0.25",
            maxredirects: "10",
            response_max_length: "1024",
            port: "5432",
        };
        expect(checked(sent)).toEqual({
            interval: 60,
            retry_interval: 20,
            maxretries: 2,
            timeout: 0.25,
            maxredirects: 10,
            response_max_length: 1024,
            port: 5432,
        });
    });

    test("takes every timeout that the form can show", () => {
        for (const timeout of [0, "0", "0.0", 0.1, "0.25", MAX_INTERVAL_SECOND]) {
            expect(checked({ timeout }).timeout).toBe(Number(timeout));
        }
        const wrongTimeouts = ["", "   ", "bogus", Number.NaN, Infinity, -Infinity, Number.MIN_VALUE, 0.099, -0.001];
        expectRefused("timeout", [...wrongTimeouts, MAX_INTERVAL_SECOND + 1, null, undefined, true], TIMEOUT_ERROR);
    });

    test("takes only a timeout of at least one second for Oracle", () => {
        for (const timeout of [0, 1, "1", MAX_INTERVAL_SECOND]) {
            expect(checked({ type: "oracledb", timeout }).timeout).toBe(Number(timeout));
        }
        const message = `Oracle timeout must be 0 or a finite number between 1 and ${MAX_INTERVAL_SECOND} seconds`;
        expectRefused("timeout", [0.1, 0.999], message, { type: "oracledb" });
    });

    test("refuses whole numbers out of range", () => {
        const times = wrong(0, MAX_INTERVAL_SECOND + 1);
        const range = `must be an integer between 1 and ${MAX_INTERVAL_SECOND} seconds`;
        expectRefused("interval", times, `Interval ${range}`);
        expectRefused("retry_interval", times, `Retry interval ${range}`);
        const counts = wrong(101, Number.MAX_SAFE_INTEGER);
        expectRefused("maxretries", counts, `Retries must be an integer between 0 and ${MAX_MONITOR_RETRIES}`);
        const redirects = `Max redirects must be an integer between 0 and ${MAX_MONITOR_REDIRECTS}`;
        expectRefused("maxredirects", counts, redirects);
        const length = `Response max length must be an integer between 0 and ${RESPONSE_BODY_LENGTH_MAX} bytes`;
        expectRefused("response_max_length", wrong(RESPONSE_BODY_LENGTH_MAX + 1), length);
    });

    test("takes the first and the last allowed number", () => {
        for (const value of [0, "0", 100, "100"]) {
            expect(checked({ maxretries: value, maxredirects: value })).toMatchObject({
                maxretries: Number(value),
                maxredirects: Number(value),
            });
        }
    });

    test("may leave out the port", () => {
        for (const port of ["", "   ", null, undefined]) {
            expect(checked({ port }).port).toBeNull();
        }
        for (const port of ["0", 0, "65535", 65_535]) {
            expect(checked({ port }).port).toBe(Number(port));
        }
        const wrongPorts = ["bogus", "80garbage", Number.NaN, Infinity, -1, 1.5, 65_536, true];
        expectRefused("port", wrongPorts, "Port must be an integer between 0 and 65535");
    });

    test("checks the numbers of a ping, and rounds its timeout", () => {
        const ping = {
            type: "ping",
            timeout: "10.4",
            packet_size: "56",
            ping_count: "3",
            ping_per_request_timeout: "2",
        };
        const numbers = { timeout: 10, packet_size: 56, ping_count: 3, ping_per_request_timeout: 2 };
        expect(checked(ping)).toMatchObject(numbers);

        const size = `Packet size must be an integer between 1 and ${PING_PACKET_SIZE_MAX}`;
        expectRefused("packet_size", wrong(0, PING_PACKET_SIZE_MAX + 1), size, ping);
        const count = `Echo requests count must be an integer between 1 and ${PING_COUNT_MAX}`;
        expectRefused("ping_count", wrong(0, PING_COUNT_MAX + 1), count, ping);
        const perPing = `Per-ping timeout must be an integer between 1 and ${PING_PER_REQUEST_TIMEOUT_MAX} seconds`;
        const wrongTimes = wrong(0, PING_PER_REQUEST_TIMEOUT_MAX + 1);
        expectRefused("ping_per_request_timeout", wrongTimes, perPing, ping);
        expectRefused("timeout", [1, 301], "Timeout must be between 1 and 300 seconds (default: 10)", ping);
    });

    test("checks the screenshot delay of a browser", () => {
        const browser = { type: "real-browser", screenshot_delay: "250" };
        expect(checked(browser)).toMatchObject({ screenshot_delay: 250 });
        const message = "Screenshot delay must be a non-negative safe integer";
        expectRefused("screenshot_delay", wrong(), message, browser);
        expectRefused(
            "screenshot_delay",
            [48_000],
            "Screenshot delay must be less than 48000ms (0.8 × interval)",
            browser
        );
        expectRefused(
            "screenshot_delay",
            [30_000],
            "Screenshot delay must be less than 30000ms (0.5 × interval)",
            browser
        );
    });
});

describe("a check", () => {
    test("gets a usual number for every stored one that makes no sense", () => {
        const stored = {
            type: "ping",
            interval: "bogus",
            retry_interval: 0,
            maxretries: Number.MAX_SAFE_INTEGER,
            timeout: 0.001,
            maxredirects: Number.MAX_SAFE_INTEGER,
            response_max_length: "bogus",
            port: "80garbage",
            packet_size: "bogus",
            ping_count: Infinity,
            ping_per_request_timeout: 0,
        };
        expect(usableSettings(monitor(stored))).toEqual({
            interval: 1,
            retry_interval: 1,
            maxretries: 0,
            timeout: 0.8,
            maxredirects: 10,
            response_max_length: 1024,
            port: null,
            packet_size: 56,
            ping_count: 1,
            ping_per_request_timeout: 2,
        });
        expect(usableSettings(monitor({ interval: 45, retry_interval: 0 }))).toMatchObject({ retry_interval: 45 });
    });

    test("may take 0.8 of the interval if no usable timeout is stored", () => {
        const wrongTimeouts = [0, "0", "", "bogus", Number.NaN, Infinity, -1, MAX_INTERVAL_SECOND + 1, null, undefined];
        for (const timeout of [...wrongTimeouts, Number.MIN_VALUE, 0.099]) {
            expect(usableTimeout(monitor({ timeout })), String(timeout)).toBe(48);
        }
        expect(usableTimeout(monitor({ timeout: "0.25" }))).toBe(0.25);
        for (const timeout of [0.1, 0.999]) {
            expect(usableTimeout(monitor({ type: "oracledb", timeout }))).toBe(48);
        }
        expect(usableTimeout(monitor({ type: "oracledb", interval: 1, timeout: 0.1 }))).toBe(1);
    });
});
