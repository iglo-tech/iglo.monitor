// @ts-nocheck

import fs from "fs";
import { log } from "@/server/logger";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import httpClient from "@/server/http-client";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { runCommandChecked } from "@/server/process-helper";
import type { BackgroundJobs } from "@/server/jobs";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { rescheduleMaintenances } from "@/server/maintenance-schedule";
import { Maintenance } from "@/server/maintenance/maintenance";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { MonitorRuntimeRegistry } from "@/server/monitor-runtime-registry";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import Monitor from "@/server/model/monitor";
import { version } from "@/package-meta";
import { isCompiledBinary } from "@/server/app-paths";
import { isDev } from "@/server/runtime-flags";
import type { AppConfigValues } from "@/server/services/app-config";
import type { DataPaths } from "@/server/services/data-directory";

dayjs.extend(utc);
dayjs.extend(timezone);

class IgloMonitorServer {
    domainExpiryRuns = { lookups: new Map<string, Promise<string | null>>(), nextAttempts: new Map<string, number>() };

    /**
     * Main maintenance list
     * @type {{}}
     */
    maintenanceList = {};

    /** For each list of monitors that is being read, its account and the monitors of it deleted since it began. */
    #listsBeingRead = new Set<{ userID: number | null; deleted: Set<number> }>();

    maintenanceOperations = new Map<number, Promise<void>>();

    /** Goes up when login is turned on. */
    automaticLoginChanges = 0;

    httpServer = undefined;
    bunHttpServer = undefined;
    io = undefined;

    /**
     * Cache Index HTML
     * @type {string}
     */
    indexHTML = "";

    /** Signs the tokens of the sessions. */
    jwtSecret: string | null = null;

    timezone: string | null = null;

    backgroundJobs: Pick<BackgroundJobs, "changeTimezone"> | null = null;

    constructor(
        store,
        settings,
        config: AppConfigValues,
        dataPaths: DataPaths,
        recordError: (error: unknown) => void = () => {},
        runtime?: RepositoryRuntime
    ) {
        this.recordError = recordError;
        this.store = store;
        this.settings = settings;
        this.config = config;
        this.dataPaths = dataPaths;
        this.runtime = runtime;
        this.environmentTimezone = config.timezone;

        httpClient.setDefaults({
            headers: {
                "User-Agent": this.getUserAgent(),
            },
            timeout: 300 * 1000,
        });

        log.info("server", "Creating Bun realtime instance");
        log.info("server", "Server Type: Bun.serve HTTP");
        this.io = new BunRealtimeAdapter(this, settings);

        this.monitorRuntimeRegistry = new MonitorRuntimeRegistry(this);
        this.notificationProviderRegistry = new NotificationProviderRegistry(settings, undefined, runtime);
        this.monitorTypeList = this.monitorRuntimeRegistry.monitorTypeList;
    }

    async loadFrontendAssets() {
        try {
            if (isCompiledBinary()) {
                const { getEmbeddedAssetRef } = await import("@/server/embedded-assets");
                const embeddedIndex = getEmbeddedAssetRef("index.html");
                if (!embeddedIndex) {
                    throw new Error("Embedded index.html is missing from the compiled binary.");
                }
                this.indexHTML = fs.readFileSync(embeddedIndex, "utf8");
            } else {
                this.indexHTML = fs.readFileSync("./dist/index.html", "utf8");
            }
        } catch (e) {
            // "dist/index.html" is not necessary for development
            if (!isDev) {
                throw new Error("Cannot find frontend assets. Build the binary with `bun run build`.", {
                    cause: e,
                });
            }
        }
    }

    /**
     * Initialise app after the database has been set up
     * @returns {Promise<void>}
     */
    async initAfterDatabaseReady() {
        const timezone = await this.getTimezone();
        log.debug("DEBUG", "Timezone: " + timezone);
        log.debug("DEBUG", "Current Time: " + dayjs().tz(timezone).format());

        await this.loadMaintenanceList();
    }

    /**
     * Load an optional monitor implementation on demand.
     * @param {string} type Monitor type
     * @returns {Promise<import("@/server/monitor-types/monitor-type").MonitorType|null>} Monitor type instance
     */
    getMonitorType(type) {
        return this.monitorRuntimeRegistry.get(type);
    }

    getLoadedMonitorType(type) {
        return this.monitorRuntimeRegistry.getLoaded(type);
    }

    /**
     * Send list of monitors to client
     * @param {Socket} socket Socket to send list on
     * @returns {Promise<object>} List of monitors
     */
    async sendMonitorList(socket) {
        return await this.#emitMonitors("monitorList", socket.userID, null);
    }

    /**
     * Update monitors in the list
     * @param {Socket} socket Socket to send list on
     * @param {number[]} monitorIDs updated monitor ids
     * @returns {Promise<void>}
     */
    async sendUpdateMonitorIntoList(socket, ...monitorIDs) {
        await this.#emitMonitors("updateMonitorIntoList", socket.userID, monitorIDs);
    }

    /**
     * Sends monitors to an account, without those whose deletion it has heard of while they were read. A client would
     * otherwise show them again.
     */
    async #emitMonitors(event: string, userID: number | null, monitorIDs: Array<number> | null) {
        const reading = { userID, deleted: new Set<number>() };
        this.#listsBeingRead.add(reading);
        try {
            const list = await this.getMonitorJSONList(userID, monitorIDs);
            for (const monitorID of reading.deleted) {
                delete list[monitorID];
            }
            if (monitorIDs === null || Object.keys(list).length > 0) {
                this.io.to(userID).emit(event, list);
            }
            return list;
        } finally {
            this.#listsBeingRead.delete(reading);
        }
    }

    /**
     * Delete Monitor from list
     * @param {Socket} socket Socket to send list on
     * @param {number} monitorID update or deleted monitor id
     * @returns {Promise<void>}
     */
    async sendDeleteMonitorFromList(socket, monitorID) {
        this.io.to(socket.userID).emit("deleteMonitorFromList", monitorID);
    }

    /** Tells an account that its monitor was deleted, and keeps it out of the lists that are still being read. */
    async sendDeletedMonitor(userID: number | null, monitorID: number) {
        for (const reading of this.#listsBeingRead) {
            if (reading.userID === userID) {
                reading.deleted.add(monitorID);
            }
        }
        await this.sendDeleteMonitorFromList({ userID }, monitorID);
    }

    /**
     * Get a list of monitors for the given user.
     * @param {string} userID - The ID of the user to get monitors for.
     * @param {number[]|null} monitorIDs - Only these monitors, or null for all.
     * @returns {Promise<object>} A promise that resolves to an object with monitor IDs as keys and monitor objects as values.
     *
     * Generated by Trelent
     */
    async getMonitorJSONList(userID, monitorIDs = null) {
        let query = " user_id = ? ";
        let queryParams = [userID];

        if (monitorIDs) {
            query += `AND id IN (${monitorIDs.map(() => "?").join(",")}) `;
            queryParams.push(...monitorIDs);
        }

        let monitorList = await this.store.find("monitor", query + "ORDER BY weight DESC, name", queryParams);

        const monitorData = monitorList.map((monitor) => ({
            id: monitor.id,
            active: monitor.active,
            name: monitor.name,
        }));
        const preloadData = await Monitor.preparePreloadData(this.store, monitorData, this);

        const result = {};
        monitorList.forEach((monitor) => (result[monitor.id] = monitor.toJSON(preloadData)));
        return result;
    }

    /**
     * Send maintenance list to client
     * @param {Socket} socket Socket.io instance to send to
     * @returns {Promise<object>} Maintenance list
     */
    async sendMaintenanceList(socket) {
        return await this.sendMaintenanceListByUserID(socket.userID);
    }

    /**
     * Send list of maintenances to user
     * @param {number} userID User to send list to
     * @returns {Promise<object>} Maintenance list
     */
    async sendMaintenanceListByUserID(userID) {
        let list = await this.getMaintenanceJSONList(userID);
        this.io.to(userID).emit("maintenanceList", list);
        return list;
    }

    /**
     * Get a list of maintenances for the given user.
     * @param {string} userID - The ID of the user to get maintenances for.
     * @returns {Promise<object>} A promise that resolves to an object with maintenance IDs as keys and maintenances objects as values.
     */
    async getMaintenanceJSONList(userID) {
        let result = {};
        for (let maintenanceID in this.maintenanceList) {
            const maintenance = this.maintenanceList[maintenanceID];
            if (maintenance.user_id === userID) {
                result[maintenanceID] = await maintenance.toJSON(this);
            }
        }
        return result;
    }

    /**
     * Load maintenance list and run
     * @param {any} userID Unused
     * @returns {Promise<void>}
     */
    async loadMaintenanceList() {
        const rows = await this.runtime.runPromise(MaintenanceRepository.use(({ list }) => list));

        for (const row of rows) {
            const maintenance = new Maintenance().import(row);
            this.maintenanceList[row.id] = maintenance;
            if (maintenance.active && (await maintenance.run(this.runtime, this, false, true))) {
                // The start also fills in what a row of an old version does not have.
                const { cron, timezone, duration, last_start_date } = maintenance;
                await this.runtime.runPromise(
                    MaintenanceRepository.use((maintenances) =>
                        maintenances.saveStart(row.id, { cron, timezone, duration, last_start_date })
                    )
                );
            }
        }
    }

    /**
     * Retrieve a specific maintenance
     * @param {number} maintenanceID ID of maintenance to retrieve
     * @returns {(object|null)} Maintenance if it exists
     */
    getMaintenance(maintenanceID) {
        if (this.maintenanceList[maintenanceID]) {
            return this.maintenanceList[maintenanceID];
        }
        return null;
    }

    /**
     * Get the IP of the client connected to the socket
     * @param {Socket} socket Socket to query
     * @returns {Promise<string>} IP of client
     */
    getClientIP(socket) {
        return this.getClientIPwithProxy(socket.client.conn.remoteAddress, socket.client.conn.request.headers);
    }

    /**
     * @param {string} clientIP Raw client IP
     * @param {IncomingHttpHeaders} headers HTTP headers
     * @returns {Promise<string>} Client IP with proxy (if trusted)
     */
    async getClientIPwithProxy(clientIP, headers) {
        if (clientIP === undefined) {
            clientIP = "";
        }

        if (await this.settings.get("trustProxy")) {
            const forwardedFor = headers["x-forwarded-for"];

            return (
                (typeof forwardedFor === "string" ? forwardedFor.split(",")[0].trim() : null) ||
                headers["x-real-ip"] ||
                clientIP.replace(/^::ffff:/, "")
            );
        } else {
            return clientIP.replace(/^::ffff:/, "");
        }
    }

    /** Whether the environment sets the timezone. The setting has no effect then. */
    isTimezoneFromEnvironment(): boolean {
        if (!this.environmentTimezone) {
            return false;
        }
        try {
            this.checkTimezone(this.environmentTimezone);
            return true;
        } catch {
            return false;
        }
    }

    /**
     * The timezone from the environment, or else from the settings, or else a guess.
     * @returns {Promise<string>} Current timezone
     */
    async getTimezone() {
        if (this.isTimezoneFromEnvironment()) {
            this.timezone = this.environmentTimezone;
            return this.environmentTimezone;
        }
        if (this.environmentTimezone) {
            log.warn("timezone", `Invalid timezone:${this.environmentTimezone} in process.env.TZ`);
        }

        let timezone = await this.settings.get("serverTimezone");

        // From Settings
        try {
            log.debug("timezone", "Using timezone from settings: " + timezone);
            if (timezone) {
                this.checkTimezone(timezone);
                this.timezone = timezone;
                return timezone;
            }
        } catch (e) {
            log.warn("timezone", e.message + " in settings");
        }

        // Guess
        try {
            let guess = dayjs.tz.guess();
            log.debug("timezone", "Guessing timezone: " + guess);
            if (guess) {
                this.checkTimezone(guess);
                this.timezone = guess;
                return guess;
            } else {
                this.timezone = "UTC";
                return "UTC";
            }
        } catch (e) {
            // Guess failed, fall back to UTC
            log.debug("timezone", "Guessed an invalid timezone. Use UTC as fallback");
            this.timezone = "UTC";
            return "UTC";
        }
    }

    /**
     * Get the current offset
     * @returns {string} Time offset
     */
    getTimezoneOffset() {
        return dayjs()
            .tz(this.timezone || this.environmentTimezone || dayjs.tz.guess())
            .format("Z");
    }

    /**
     * Throw an error if the timezone is invalid
     * @param {string} timezone Timezone to test
     * @returns {void}
     * @throws The timezone is invalid
     */
    checkTimezone(timezone) {
        try {
            dayjs.utc("2013-11-18 11:55").tz(timezone).format();
        } catch (e) {
            throw new Error("Invalid timezone:" + timezone);
        }
    }

    /**
     * Set the current server timezone and environment variables
     * @param {string} timezone Timezone to set
     * @returns {Promise<void>}
     */
    async setTimezone(timezone) {
        this.checkTimezone(timezone);
        await this.settings.set("serverTimezone", timezone, "general");
        this.timezone = timezone;
        await this.applyTimezoneChange();
    }

    /**
     * Apply a changed server timezone to the background jobs and the running maintenances
     * @returns {Promise<Set<number>>} The owners who got the new list
     */
    async applyTimezoneChange() {
        await this.backgroundJobs?.changeTimezone();
        return await rescheduleMaintenances(this.runtime, this);
    }

    /**
     * TODO: Listen logic should be moved to here
     * @returns {Promise<void>}
     */
    async start() {
        let enable = await this.settings.get("nscd");

        if (enable || enable === null) {
            await this.startNSCDServices();
        }
    }

    /**
     * Stop the server
     * @returns {Promise<void>}
     */
    async stop() {
        if (!this.store.isOpen()) {
            return;
        }

        let enable = await this.settings.get("nscd");

        if (enable || enable === null) {
            await this.stopNSCDServices();
        }
    }

    /**
     * Start all system services (e.g. nscd)
     * For now, only used in Docker
     * @returns {void}
     */
    async startNSCDServices() {
        if (this.config.hasContainerServices) {
            try {
                log.info("services", "Starting nscd");
                await runCommandChecked("sudo", ["service", "nscd", "start"]);
            } catch (e) {
                log.info("services", "Failed to start nscd");
            }
        }
    }

    /**
     * Stop all system services
     * @returns {void}
     */
    async stopNSCDServices() {
        if (this.config.hasContainerServices) {
            try {
                log.info("services", "Stopping nscd");
                await runCommandChecked("sudo", ["service", "nscd", "stop"]);
            } catch (e) {
                log.info("services", "Failed to stop nscd");
            }
        }
    }

    /**
     * Default User-Agent when making HTTP requests
     * @returns {string} User-Agent
     */
    getUserAgent() {
        return "iglo.monitor/" + version;
    }

    /**
     * Force connected sockets of a user to refresh and disconnect.
     * Used for resetting password.
     * @param {string} userID User ID
     * @param {string?} currentSocketID Current socket ID
     * @returns {void}
     */
    disconnectAllSocketClients(userID, currentSocketID: string | undefined = undefined) {
        for (const socket of this.io.sockets.sockets.values()) {
            if (socket.userID === userID && socket.id !== currentSocketID) {
                try {
                    socket.emit("refresh");
                    socket.disconnect();
                } catch (e) {}
            }
        }
    }
}

export { IgloMonitorServer };
