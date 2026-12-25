// @ts-nocheck

import { parseJsonSetting } from "@/server/json-setting";
import utc from "dayjs/plugin/utc";
import { areGroupsActive, lineage } from "@/server/monitor-tree";
import dayjs from "dayjs";
import { log } from "@/server/logger";
import {
    UP,
    DOWN,
    PENDING,
    MAINTENANCE,
    MAX_INTERVAL_SECOND,
    MIN_INTERVAL_SECOND,
    MIN_PROVIDER_TIMEOUT_SECOND,
    MAX_MONITOR_RETRIES,
    MAX_MONITOR_REDIRECTS,
    SQL_DATETIME_FORMAT,
    PING_PACKET_SIZE_MIN,
    PING_PACKET_SIZE_MAX,
    PING_PACKET_SIZE_DEFAULT,
    PING_GLOBAL_TIMEOUT_MIN,
    PING_GLOBAL_TIMEOUT_MAX,
    PING_GLOBAL_TIMEOUT_DEFAULT,
    PING_COUNT_MIN,
    PING_COUNT_MAX,
    PING_COUNT_DEFAULT,
    PING_PER_REQUEST_TIMEOUT_MIN,
    PING_PER_REQUEST_TIMEOUT_MAX,
    PING_PER_REQUEST_TIMEOUT_DEFAULT,
    RESPONSE_BODY_LENGTH_DEFAULT,
    RESPONSE_BODY_LENGTH_MAX,
} from "@/constants";
import type { StoredMonitor } from "@/server/monitor-record";
import { SQLiteModel } from "@/server/sqlite-model";
import zlib from "node:zlib";
import { promisify } from "node:util";

const brotliCompress = promisify(zlib.brotliCompress);

dayjs.extend(utc);

function normalizeNumber(value, { error, integer = false, safeInteger = false, min, max }) {
    if (
        (typeof value !== "number" && typeof value !== "string") ||
        (typeof value === "string" && value.trim() === "")
    ) {
        throw new Error(error);
    }

    const number = Number(value);
    if (
        !Number.isFinite(number) ||
        (integer && !Number.isInteger(number)) ||
        (safeInteger && !Number.isSafeInteger(number)) ||
        number < min ||
        number > max
    ) {
        throw new Error(error);
    }
    return number;
}

function runtimeNumber(value, fallback, { integer = false, safeInteger = false, min, max }) {
    const number = Number(value);
    return Number.isFinite(number) &&
        (!integer || Number.isInteger(number)) &&
        (!safeInteger || Number.isSafeInteger(number)) &&
        number >= min &&
        number <= max
        ? number
        : fallback;
}

/**
 * status:
 *      0 = DOWN
 *      1 = UP
 *      2 = PENDING
 *      3 = MAINTENANCE
 */
class Monitor extends SQLiteModel {
    /** Loading a monitor gives it every column under its own name. */
    columns(): StoredMonitor {
        return this;
    }

    getEffectiveTimeout() {
        const interval = runtimeNumber(this.interval, MIN_INTERVAL_SECOND, {
            integer: true,
            min: MIN_INTERVAL_SECOND,
            max: MAX_INTERVAL_SECOND,
        });
        const minimum = this.type === "oracledb" ? 1 : MIN_PROVIDER_TIMEOUT_SECOND;
        return runtimeNumber(this.timeout, Math.max(minimum, interval * 0.8), {
            min: minimum,
            max: MAX_INTERVAL_SECOND,
        });
    }

    normalizeRuntimeConfig() {
        this.interval = runtimeNumber(this.interval, MIN_INTERVAL_SECOND, {
            integer: true,
            min: MIN_INTERVAL_SECOND,
            max: MAX_INTERVAL_SECOND,
        });
        this.retryInterval = runtimeNumber(this.retryInterval, this.interval, {
            integer: true,
            min: MIN_INTERVAL_SECOND,
            max: MAX_INTERVAL_SECOND,
        });
        this.maxretries = runtimeNumber(this.maxretries, 0, {
            safeInteger: true,
            min: 0,
            max: MAX_MONITOR_RETRIES,
        });
        this.timeout = this.getEffectiveTimeout();
        this.maxredirects = runtimeNumber(this.maxredirects, 10, {
            safeInteger: true,
            min: 0,
            max: MAX_MONITOR_REDIRECTS,
        });
        this.response_max_length = runtimeNumber(
            this.response_max_length !== undefined ? this.response_max_length : this.responseMaxLength,
            RESPONSE_BODY_LENGTH_DEFAULT,
            {
                integer: true,
                min: 0,
                max: RESPONSE_BODY_LENGTH_MAX,
            }
        );
        this.port =
            this.port === null || this.port === undefined || (typeof this.port === "string" && !this.port.trim())
                ? null
                : runtimeNumber(this.port, null, { integer: true, min: 0, max: 65535 });

        if (this.type === "ping") {
            this.packetSize = runtimeNumber(this.packetSize, PING_PACKET_SIZE_DEFAULT, {
                integer: true,
                min: PING_PACKET_SIZE_MIN,
                max: PING_PACKET_SIZE_MAX,
            });
            this.ping_count = runtimeNumber(this.ping_count, PING_COUNT_DEFAULT, {
                integer: true,
                min: PING_COUNT_MIN,
                max: PING_COUNT_MAX,
            });
            this.ping_per_request_timeout = runtimeNumber(
                this.ping_per_request_timeout,
                PING_PER_REQUEST_TIMEOUT_DEFAULT,
                {
                    integer: true,
                    min: PING_PER_REQUEST_TIMEOUT_MIN,
                    max: PING_PER_REQUEST_TIMEOUT_MAX,
                }
            );
        }

        if (this.type === "real-browser") {
            this.screenshot_delay = runtimeNumber(this.screenshot_delay, 0, {
                safeInteger: true,
                min: 0,
                max: Number.MAX_SAFE_INTEGER,
            });
        }
    }

    /**
     * Is the TLS expiry notification enabled?
     * @returns {boolean} Enabled?
     */
    isEnabledExpiryNotification() {
        return Boolean(this.expiryNotification);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Should TLS errors be ignored?
     */
    getIgnoreTls() {
        return Boolean(this.ignoreTls);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Is the monitor in upside down mode?
     */
    isUpsideDown() {
        return Boolean(this.upsideDown);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Invert keyword match?
     */
    isInvertKeyword() {
        return Boolean(this.invertKeyword);
    }

    /**
     * Get accepted status codes
     * @returns {object} Accepted status codes
     */
    getAcceptedStatuscodes() {
        return JSON.parse(this.accepted_statuscodes_json);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Should save response data on success?
     */
    getSaveResponse() {
        return Boolean(this.save_response);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Should save response data on error?
     */
    getSaveErrorResponse() {
        return Boolean(this.save_error_response);
    }

    /**
     * Save response body to a heartbeat if response saving is enabled.
     * @param {import("@/server/sqlite-model").SQLiteModel} model Heartbeat model to populate.
     * @param {unknown} data Response payload.
     * @returns {void}
     */
    async saveResponseData(model, data) {
        if (data === undefined) {
            return;
        }

        let responseData = data;
        if (typeof responseData !== "string") {
            try {
                responseData = JSON.stringify(responseData);
            } catch (error) {
                responseData = String(responseData);
            }
        }

        const maxSize = this.response_max_length ?? RESPONSE_BODY_LENGTH_DEFAULT;
        if (responseData.length > maxSize) {
            responseData = responseData.substring(0, maxSize) + "... (truncated)";
        }

        // Offload brotli compression from main event loop to libuv thread pool
        model.response = (await brotliCompress(Buffer.from(responseData, "utf8"))).toString("base64");
    }

    /**
     * Apply supported Bun fetch transport options and fail loudly for unsupported legacy options.
     * @param {object} options HTTP request options
     * @returns {Promise<void>}
     */
    async assertFetchHttpTransportSupported(options = {}, store) {
        const { assertFetchHttpTransportSupported } = await import("@/server/monitor-http");
        return assertFetchHttpTransportSupported(this, options, store);
    }

    /**
     * Make a request using the internal fetch wrapper
     * @param {object} options Options for the HTTP client
     * @param {boolean} finalCall Should this be the final call i.e
     * don't retry on failure
     * @returns {object} HTTP response
     */
    async makeHttpMonitorRequest(options, finalCall = false, deadline = Date.now() + options.timeout) {
        const { makeHttpMonitorRequest } = await import("@/server/monitor-http");
        return makeHttpMonitorRequest(this, options, finalCall, deadline);
    }

    /**
     * Helper Method:
     * returns URL object for further usage
     * returns null if url is invalid
     * @returns {(null|URL)} Monitor URL
     */
    getUrl() {
        try {
            return new URL(this.url);
        } catch (_) {
            return null;
        }
    }

    /**
     * Example: http: or https:
     * @returns {(null|string)} URL's protocol
     */
    getURLProtocol() {
        const url = this.getUrl();
        if (url) {
            return this.getUrl().protocol;
        } else {
            return null;
        }
    }

    /**
     * Get the status of the previous heartbeat
     * @param {number} monitorID ID of monitor to check
     * @returns {Promise<LooseObject<any>>} Previous heartbeat
     */
    static async getPreviousHeartbeat(store, monitorID) {
        return await store.findOne("heartbeat", " id = (select MAX(id) from heartbeat where monitor_id = ?)", [
            monitorID,
        ]);
    }

    /**
     * Check if monitor is under maintenance
     * @param {number} monitorID ID of monitor to check
     * @returns {Promise<boolean>} Is the monitor under maintenance
     */
    static async isUnderMaintenance(store, monitorID, server): Promise<boolean> {
        const maintenanceIDList = await store.getCol(
            `
            SELECT maintenance_id FROM monitor_maintenance
            WHERE monitor_id = ?
        `,
            [monitorID]
        );

        for (const maintenanceID of maintenanceIDList) {
            const maintenance = await server.getMaintenance(maintenanceID);
            if (maintenance && (await maintenance.isUnderMaintenance(server))) {
                return true;
            }
        }

        const parent = await Monitor.getParent(monitorID, store);
        if (parent !== null) {
            return await Monitor.isUnderMaintenance(store, parent.id, server);
        }

        return false;
    }

    /**
     * Make sure monitor interval is between bounds
     * @returns {void}
     * @throws Interval is outside of range
     */
    validate() {
        this.interval = normalizeNumber(this.interval, {
            error: `Interval must be an integer between ${MIN_INTERVAL_SECOND} and ${MAX_INTERVAL_SECOND} seconds`,
            integer: true,
            min: MIN_INTERVAL_SECOND,
            max: MAX_INTERVAL_SECOND,
        });
        this.retryInterval = normalizeNumber(this.retryInterval, {
            error: `Retry interval must be an integer between ${MIN_INTERVAL_SECOND} and ${MAX_INTERVAL_SECOND} seconds`,
            integer: true,
            min: MIN_INTERVAL_SECOND,
            max: MAX_INTERVAL_SECOND,
        });
        this.maxretries = normalizeNumber(this.maxretries, {
            error: `Retries must be an integer between 0 and ${MAX_MONITOR_RETRIES}`,
            safeInteger: true,
            min: 0,
            max: MAX_MONITOR_RETRIES,
        });
        const minimumTimeout = this.type === "oracledb" ? 1 : MIN_PROVIDER_TIMEOUT_SECOND;
        this.timeout = normalizeNumber(this.timeout, {
            error: `${this.type === "oracledb" ? "Oracle timeout" : "Timeout"} must be 0 or a finite number between ${minimumTimeout} and ${MAX_INTERVAL_SECOND} seconds`,
            min: Number(this.timeout) === 0 ? 0 : minimumTimeout,
            max: MAX_INTERVAL_SECOND,
        });
        this.maxredirects = normalizeNumber(this.maxredirects, {
            error: `Max redirects must be an integer between 0 and ${MAX_MONITOR_REDIRECTS}`,
            safeInteger: true,
            min: 0,
            max: MAX_MONITOR_REDIRECTS,
        });
        this.response_max_length = normalizeNumber(
            this.response_max_length !== undefined ? this.response_max_length : this.responseMaxLength,
            {
                error: `Response max length must be an integer between 0 and ${RESPONSE_BODY_LENGTH_MAX} bytes`,
                integer: true,
                min: 0,
                max: RESPONSE_BODY_LENGTH_MAX,
            }
        );
        if (this.responseMaxLength !== undefined) {
            this.responseMaxLength = this.response_max_length;
        }
        if (this.port === null || this.port === undefined || (typeof this.port === "string" && !this.port.trim())) {
            this.port = null;
        } else {
            this.port = normalizeNumber(this.port, {
                error: "Port must be an integer between 0 and 65535",
                integer: true,
                min: 0,
                max: 65535,
            });
        }

        // The lists and objects that are stored as JSON are checked by checkJsonSettings.
        if (this.headers) {
            try {
                parseJsonSetting(this.headers);
            } catch (e) {
                throw new Error(`Headers must be valid JSON: ${e.message}`);
            }
        }

        if (this.type === "ping") {
            // ping parameters validation
            this.packetSize = normalizeNumber(this.packetSize, {
                error: `Packet size must be an integer between ${PING_PACKET_SIZE_MIN} and ${PING_PACKET_SIZE_MAX}`,
                integer: true,
                min: PING_PACKET_SIZE_MIN,
                max: PING_PACKET_SIZE_MAX,
            });
            this.ping_per_request_timeout = normalizeNumber(this.ping_per_request_timeout, {
                error: `Per-ping timeout must be an integer between ${PING_PER_REQUEST_TIMEOUT_MIN} and ${PING_PER_REQUEST_TIMEOUT_MAX} seconds`,
                integer: true,
                min: PING_PER_REQUEST_TIMEOUT_MIN,
                max: PING_PER_REQUEST_TIMEOUT_MAX,
            });
            this.ping_count = normalizeNumber(this.ping_count, {
                error: `Echo requests count must be an integer between ${PING_COUNT_MIN} and ${PING_COUNT_MAX}`,
                integer: true,
                min: PING_COUNT_MIN,
                max: PING_COUNT_MAX,
            });

            if (this.timeout) {
                const pingGlobalTimeout = Math.round(this.timeout);

                if (
                    pingGlobalTimeout < this.ping_per_request_timeout ||
                    pingGlobalTimeout < PING_GLOBAL_TIMEOUT_MIN ||
                    pingGlobalTimeout > PING_GLOBAL_TIMEOUT_MAX
                ) {
                    throw new Error(
                        `Timeout must be between ${PING_GLOBAL_TIMEOUT_MIN} and ${PING_GLOBAL_TIMEOUT_MAX} seconds (default: ${PING_GLOBAL_TIMEOUT_DEFAULT})`
                    );
                }

                this.timeout = pingGlobalTimeout;
            }
        }

        if (this.type === "real-browser") {
            // screenshot_delay validation
            const delay = normalizeNumber(this.screenshot_delay, {
                error: "Screenshot delay must be a non-negative safe integer",
                safeInteger: true,
                min: 0,
                max: Number.MAX_SAFE_INTEGER,
            });

            // Must not exceed 0.8 * timeout (page.goto timeout is interval * 1000 * 0.8)
            const maxDelayFromTimeout = this.interval * 1000 * 0.8;
            if (delay >= maxDelayFromTimeout) {
                throw new Error(`Screenshot delay must be less than ${maxDelayFromTimeout}ms (0.8 × interval)`);
            }

            // Must not exceed 0.5 * interval to prevent blocking next check
            const maxDelayFromInterval = this.interval * 1000 * 0.5;
            if (delay >= maxDelayFromInterval) {
                throw new Error(`Screenshot delay must be less than ${maxDelayFromInterval}ms (0.5 × interval)`);
            }
            this.screenshot_delay = delay;
        }

        if (this.type === "mongodb" && this.databaseQuery) {
            // Validate that databaseQuery is valid JSON
            try {
                parseJsonSetting(this.databaseQuery);
            } catch (error) {
                throw new Error(`Invalid JSON in database query: ${error.message}`);
            }
        }
    }

    /**
     * Gets Parent of the monitor, or null if the monitor is in a parent loop
     * @param {number} monitorID ID of monitor to get
     * @returns {Promise<LooseObject<any>>} Parent
     */
    static async getParent(monitorID, store) {
        return await store.getRow(
            `
            SELECT parent.* FROM monitor child
            JOIN monitor parent ON parent.id = child.parent
            WHERE child.id = ? AND child.id NOT IN ${lineage("child.parent")}
        `,
            [monitorID]
        );
    }

    /**
     * Gets all Children of the monitor, without those that are in a parent loop with it
     * @param {number} monitorID ID of monitor to get
     * @returns {Promise<LooseObject<any>[]>} Children
     */
    static async getChildren(monitorID, store) {
        return await store.getAll(
            `
            SELECT * FROM monitor
            WHERE parent = ? AND id NOT IN ${lineage("?")}
        `,
            [monitorID, monitorID]
        );
    }

    /**
     * Checks recursive if parent (ancestors) are active
     * @param {number} monitorID ID of the monitor to get
     * @returns {Promise<boolean>} Is the parent monitor active?
     */
    static async isParentActive(monitorID, store) {
        return areGroupsActive(store, monitorID);
    }
}

export default Monitor;
