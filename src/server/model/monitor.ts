// @ts-nocheck

import utc from "dayjs/plugin/utc";
import { areGroupsActive, lineage } from "@/server/monitor-tree";
import dayjs from "dayjs";
import { log } from "@/server/logger";
import { RESPONSE_BODY_LENGTH_DEFAULT } from "@/constants";
import { usableSettings, usableTimeout } from "@/server/monitor-config";
import type { StoredMonitor } from "@/server/monitor-record";
import { SQLiteModel } from "@/server/sqlite-model";
import zlib from "node:zlib";
import { promisify } from "node:util";

const brotliCompress = promisify(zlib.brotliCompress);

dayjs.extend(utc);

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
        return usableTimeout(this);
    }

    normalizeRuntimeConfig() {
        const { retryInterval = this.retry_interval, packetSize = this.packet_size } = this;
        const usable = usableSettings({ ...this.columns(), retry_interval: retryInterval, packet_size: packetSize });
        Object.assign(this, usable, { retryInterval: usable.retry_interval });
        if (usable.packet_size !== undefined) {
            this.packetSize = usable.packet_size;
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
