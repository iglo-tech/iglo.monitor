// @ts-nocheck

import { parseJsonSetting } from "@/server/json-setting";
import { describeJsonSettings, findSettingsError } from "@/server/monitor-json-settings";
import utc from "dayjs/plugin/utc";
import httpClient from "@/server/http-client";
import { areGroupsActive, lineage, readMonitorTree } from "@/server/monitor-tree";
import dayjs from "dayjs";
import { log } from "@/server/logger";
import { dockerURL } from "@/util/docker-url";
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
import { flipStatus } from "@/util/status";
import { getTotalClientInRoom } from "@/server/client-room";
import { SQLiteModel } from "@/server/sqlite-model";
import { Notification } from "@/server/notification";
import { belongsToOtherAccount } from "@/server/account-ownership";
import {
    CheckError,
    checkError,
    describeConnectionError,
    hostOf,
    secretsOfMonitor,
    SENSITIVE_SETTINGS,
} from "@/server/connection-error";
import { DockerHost } from "@/server/docker";
import zlib from "node:zlib";
import { promisify } from "node:util";
import { version } from "@/package-meta";

// Timer and wall-clock rounding can put a scheduled heartbeat just before its deadline.
const RESEND_SCHEDULER_TOLERANCE_MS = 100;
export const PUSH_RESEND_TOLERANCE_MS = 5_000;

const brotliCompress = promisify(zlib.brotliCompress);
// oxlint-disable-next-line iglo/no-global-state -- Legacy cache, until #115 rewrites the models.
let rootCertificates;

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
     * Return an object that ready to parse to JSON
     * @param {object} preloadData to prevent n+1 problems, we query the data in a batch outside of this function
     * @param {boolean} includeSensitiveData Include sensitive data in
     * JSON
     * @returns {object} Object ready to parse
     */
    toJSON(preloadData = {}, includeSensitiveData = true) {
        const path = preloadData.paths.get(this.id) || [];
        const pathName = path.join(" / ");
        const { value: jsonSetting, ...unreadable } = describeJsonSettings(this);

        let data = {
            id: this.id,
            name: this.name,
            description: this.description,
            path,
            pathName,
            parent: preloadData.inLoop.has(this.id) ? null : this.parent,
            childrenIDs: preloadData.childrenIDs.get(this.id) || [],
            url: this.url,
            wsIgnoreSecWebsocketAcceptHeader: this.getWsIgnoreSecWebsocketAcceptHeader(),
            wsSubprotocol: this.wsSubprotocol,
            method: this.method,
            hostname: this.hostname,
            port: this.port,
            location: this.location,
            protocol: this.protocol,
            maxretries: this.maxretries,
            weight: this.weight,
            active: preloadData.activeStatus.get(this.id),
            forceInactive: preloadData.forceInactive.get(this.id),
            type: this.type,
            subtype: this.subtype,
            timeout: this.timeout,
            interval: this.interval,
            retryInterval: this.retryInterval,
            retryOnlyOnStatusCodeFailure: Boolean(this.retry_only_on_status_code_failure),
            keyword: this.keyword,
            invertKeyword: this.isInvertKeyword(),
            expiryNotification: this.isEnabledExpiryNotification(),
            domainExpiryNotification: Boolean(this.domainExpiryNotification),
            ignoreTls: this.getIgnoreTls(),
            upsideDown: this.isUpsideDown(),
            packetSize: this.packetSize,
            maxredirects: this.maxredirects,
            accepted_statuscodes: jsonSetting("accepted_statuscodes"),
            dns_resolve_type: this.dns_resolve_type,
            dns_resolve_server: this.dns_resolve_server,
            dns_last_result: this.dns_last_result,
            docker_container: this.docker_container,
            docker_host: this.docker_host,
            proxyId: this.proxy_id,
            notificationIDList: preloadData.notifications.get(this.id) || {},
            tags: preloadData.tags.get(this.id) || [],
            maintenance: preloadData.maintenanceStatus.get(this.id),
            mqttTopic: this.mqttTopic,
            mqttSuccessMessage: this.mqttSuccessMessage,
            mqttCheckType: this.mqttCheckType,
            databaseQuery: this.databaseQuery,
            authMethod: this.authMethod,
            grpcUrl: this.grpcUrl,
            grpcProtobuf: this.grpcProtobuf,
            grpcMethod: this.grpcMethod,
            grpcServiceName: this.grpcServiceName,
            grpcEnableTls: this.getGrpcEnableTls(),
            radiusCalledStationId: this.radiusCalledStationId,
            radiusCallingStationId: this.radiusCallingStationId,
            game: this.game,
            gamedigGivenPortOnly: this.getGameDigGivenPortOnly(),
            httpBodyEncoding: this.httpBodyEncoding,
            jsonPath: this.jsonPath,
            expectedValue: this.expectedValue,
            system_service_name: this.system_service_name,
            kafkaProducerTopic: this.kafkaProducerTopic,
            kafkaProducerBrokers: jsonSetting("kafkaProducerBrokers"),
            kafkaProducerSsl: this.getKafkaProducerSsl(),
            kafkaProducerAllowAutoTopicCreation: this.getKafkaProducerAllowAutoTopicCreation(),
            kafkaProducerMessage: this.kafkaProducerMessage,
            screenshot_delay: this.screenshot_delay,
            cacheBust: this.getCacheBust(),
            remote_browser: this.remote_browser,
            snmpOid: this.snmpOid,
            jsonPathOperator: this.jsonPathOperator,
            snmpVersion: this.snmpVersion,
            smtpSecurity: this.smtpSecurity,
            rabbitmqNodes: jsonSetting("rabbitmqNodes"),
            conditions: jsonSetting("conditions"),
            ...unreadable,
            ipFamily: this.ipFamily,
            expectedTlsAlert: this.expected_tls_alert,

            // ping advanced options
            ping_numeric: this.isPingNumeric(),
            ping_count: this.ping_count,
            ping_per_request_timeout: this.ping_per_request_timeout,

            // response saving options
            saveResponse: this.getSaveResponse(),
            saveErrorResponse: this.getSaveErrorResponse(),
            responseMaxLength: this.response_max_length ?? RESPONSE_BODY_LENGTH_DEFAULT,
        };

        if (includeSensitiveData) {
            data = {
                ...data,
                ...Object.fromEntries(Object.keys(SENSITIVE_SETTINGS).map((name) => [name, this[name]])),
                kafkaProducerSaslOptions: jsonSetting("kafkaProducerSaslOptions"),
            };
        }

        data.includeSensitiveData = includeSensitiveData;
        return data;
    }

    /**
     * Get all tags applied to this monitor
     * @returns {Promise<LooseObject<any>[]>} List of tags on the
     * monitor
     */
    async getTags(store) {
        return await store.getAll(
            "SELECT mt.*, tag.name, tag.color FROM monitor_tag mt JOIN tag ON mt.tag_id = tag.id WHERE mt.monitor_id = ? ORDER BY tag.name",
            [this.id]
        );
    }

    /**
     * Is the TLS expiry notification enabled?
     * @returns {boolean} Enabled?
     */
    isEnabledExpiryNotification() {
        return Boolean(this.expiryNotification);
    }

    /**
     * Check if ping should use numeric output only
     * @returns {boolean} True if IP addresses will be output instead of symbolic hostnames
     */
    isPingNumeric() {
        return Boolean(this.ping_numeric);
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
     * @returns {boolean} Should WS headers be ignored?
     */
    getWsIgnoreSecWebsocketAcceptHeader() {
        return Boolean(this.wsIgnoreSecWebsocketAcceptHeader);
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
     * Parse to boolean
     * @returns {boolean} Enable TLS for gRPC?
     */
    getGrpcEnableTls() {
        return Boolean(this.grpcEnableTls);
    }

    /**
     * Parse to boolean
     * @returns {boolean} if cachebusting is enabled
     */
    getCacheBust() {
        return Boolean(this.cacheBust);
    }

    /**
     * Get accepted status codes
     * @returns {object} Accepted status codes
     */
    getAcceptedStatuscodes() {
        return JSON.parse(this.accepted_statuscodes_json);
    }

    /**
     * Get if game dig should only use the port which was provided
     * @returns {boolean} gamedig should only use the provided port
     */
    getGameDigGivenPortOnly() {
        return Boolean(this.gamedigGivenPortOnly);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Kafka Producer Ssl enabled?
     */
    getKafkaProducerSsl() {
        return Boolean(this.kafkaProducerSsl);
    }

    /**
     * Parse to boolean
     * @returns {boolean} Kafka Producer Allow Auto Topic Creation Enabled?
     */
    getKafkaProducerAllowAutoTopicCreation() {
        return Boolean(this.kafkaProducerAllowAutoTopicCreation);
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
     * Start monitor
     * @param {Server} io Socket server instance
     * @param {number} firstDelay Milliseconds before the first check
     * @returns {Promise<void>}
     */
    async start(io, heartbeatData, server, runHeartbeatWrite = (_signal, operation) => operation(), firstDelay = 0) {
        const store = heartbeatData.store;
        this.normalizeRuntimeConfig();
        this.clearHeartbeatTimer();
        this.isStop = false;
        this.isAsleep = false;
        const generation = (this.heartbeatGeneration || 0) + 1;
        this.heartbeatGeneration = generation;

        let previousBeat = null;
        let retries = 0;
        const isStale = () => this.isStop || this.heartbeatGeneration !== generation;

        // Below a paused group a monitor checks nothing. It only looks again after its interval, so it cannot stay
        // asleep if nobody wakes it.
        const fallsAsleep = async () => {
            if (await Monitor.isParentActive(this.id, store)) {
                return false;
            }
            if (!isStale()) {
                this.isAsleep = true;
                this.scheduleHeartbeat(safeBeat, this.interval * 1000);
            }
            return true;
        };

        const beat = async (signal) => {
            if (isStale() || (await fallsAsleep()) || isStale()) {
                return;
            }
            if (this.isAsleep) {
                this.isAsleep = false;
                if (this.type === "push") {
                    // Nobody could push during the pause, so the next push gets a full interval.
                    this.scheduleHeartbeat(safeBeat, this.interval * 1000);
                    return;
                }
            }
            let beatInterval = this.interval;

            if (!beatInterval) {
                beatInterval = 1;
            }

            if (server.config.demoMode) {
                if (beatInterval < 20) {
                    console.log("beat interval too low, reset to 20s");
                    beatInterval = 20;
                }
            }

            if (!previousBeat || this.type === "push") {
                previousBeat = await heartbeatData.latest(this.id);
                if (previousBeat) {
                    retries = previousBeat.retries;
                }
            }

            let isFirstBeat = !previousBeat;

            let model = heartbeatData.store.createModel("heartbeat");
            model.monitor_id = this.id;
            model.time = heartbeatData.store.isoDateTimeMillis(dayjs.utc());
            model.status = DOWN;
            model.downCount = previousBeat?.downCount || 0;

            if (this.isUpsideDown()) {
                model.status = flipStatus(model.status);
            }

            const settingsError = findSettingsError(
                this,
                Boolean(server.monitorTypeList?.[this.type]?.supportsConditions)
            );

            try {
                if (await Monitor.isUnderMaintenance(heartbeatData.store, this.id, server)) {
                    model.msg = "Monitor under maintenance";
                    model.status = MAINTENANCE;
                } else if (settingsError) {
                    // Also upside down: that nobody checked is no good news.
                    model.status = DOWN;
                    throw settingsError;
                } else if (this.type === "http" || this.type === "keyword" || this.type === "json-query") {
                    const { checkHttpMonitor } = await import("@/server/monitor-http");
                    await checkHttpMonitor(this, model, store, server);
                } else if (this.type === "ping") {
                    const { ping } = await import("@/server/ping");
                    model.ping = await ping(
                        this.hostname,
                        this.ping_count,
                        "",
                        this.ping_numeric,
                        this.packetSize,
                        this.timeout,
                        this.ping_per_request_timeout
                    );
                    model.msg = "";
                    model.status = UP;
                } else if (this.type === "push") {
                    // Type: Push
                    log.debug(
                        "monitor",
                        `[${this.name}] Checking monitor at ${dayjs().format("YYYY-MM-DD HH:mm:ss.SSS")}`
                    );
                    const bufferTime = 1000; // 1s buffer to accommodate clock differences

                    if (previousBeat) {
                        const msSinceLastBeat = dayjs.utc().valueOf() - dayjs.utc(previousBeat.time).valueOf();

                        log.debug("monitor", `[${this.name}] msSinceLastBeat = ${msSinceLastBeat}`);

                        // If the previous beat was down or pending we use the regular
                        // beatInterval/retryInterval in the setTimeout further below
                        if (
                            previousBeat.status !== (this.isUpsideDown() ? DOWN : UP) ||
                            msSinceLastBeat > beatInterval * 1000 + bufferTime
                        ) {
                            model.duration = Math.round(msSinceLastBeat / 1000);
                            throw new CheckError("No heartbeat in the time window");
                        } else {
                            let timeout = beatInterval * 1000 - msSinceLastBeat;
                            if (timeout < 0) {
                                timeout = bufferTime;
                            } else {
                                timeout += bufferTime;
                            }
                            // No need to insert successful heartbeat for push type, so end here
                            retries = 0;
                            log.debug("monitor", `[${this.name}] timeout = ${timeout}`);
                            this.scheduleHeartbeat(safeBeat, timeout);
                            return;
                        }
                    } else {
                        model.duration = beatInterval;
                        throw new CheckError("No heartbeat in the time window");
                    }
                } else if (this.type === "docker") {
                    log.debug("monitor", `[${this.name}] Prepare Options for Axios`);

                    // Docker reports container names with a leading slash.
                    const container = String(this.docker_container ?? "").replace(/^\//, "");

                    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
                        throw new CheckError("Invalid Docker container name or ID");
                    }

                    const options = {
                        url: `/containers/${encodeURIComponent(container)}/json`,
                        timeout: this.timeout * 1000,
                        headers: {
                            Accept: "*/*",
                        },
                    };

                    if (await belongsToOtherAccount(store, "docker_host", this.docker_host, this.user_id)) {
                        throw new CheckError("Failed to load docker host config");
                    }

                    const dockerHost = await store.load("docker_host", this.docker_host);

                    if (!dockerHost) {
                        throw new CheckError("Failed to load docker host config");
                    }

                    if (dockerHost.docker_type === "socket") {
                        options.socketPath = dockerHost.docker_daemon;
                        options.url = "http://localhost" + options.url;
                    } else if (dockerHost.docker_type === "tcp") {
                        options.baseURL = dockerURL(dockerHost.docker_daemon);
                        options.tls = {
                            ...(await DockerHost.getHttpsAgentOptions(
                                dockerHost.docker_type,
                                options.baseURL,
                                server.dataPaths.dockerTlsDir
                            )),
                            rejectUnauthorized: !this.getIgnoreTls(),
                        };
                        // Bun fetch cannot enable SSL_OP_LEGACY_SERVER_CONNECT for older Docker daemons.
                        log.debug(
                            "monitor",
                            `[${this.name}] Docker-over-TCP uses Bun fetch TLS; legacy TLS renegotiation is not supported`
                        );
                    }

                    log.debug("monitor", `[${this.name}] HTTP Request`);
                    let res = await httpClient.request(options);

                    if (!res.data.State) {
                        throw new CheckError("Container state is not available");
                    }
                    if (!res.data.State.Running) {
                        throw checkError`Container State is ${res.data.State.Status}`;
                    }
                    if (res.data.State.Paused) {
                        throw new CheckError("Container is in a paused state");
                    }
                    if (res.data.State.Restarting) {
                        model.status = PENDING;
                        model.msg = "Container is reporting it is currently restarting";
                    } else if (res.data.State.Health && res.data.State.Health.Status !== "none") {
                        // if healthchecks are disabled (?), Health MAY not be present
                        if (res.data.State.Health.Status === "healthy") {
                            model.status = UP;
                            model.msg = "healthy";
                        } else if (res.data.State.Health.Status === "unhealthy") {
                            throw new CheckError("Container State is unhealthy according to its healthcheck");
                        } else {
                            model.status = PENDING;
                            model.msg = res.data.State.Health.Status;
                        }
                    } else {
                        model.status = UP;
                        model.msg = `Container has not reported health and is currently ${res.data.State.Status}. As it is running, it is considered UP. Consider adding a health check for better service visibility`;
                    }
                } else if (this.type === "radius") {
                    let startTime = dayjs().valueOf();

                    // Handle monitors that were created before the
                    // update and as such don't have a value for
                    // this.port.
                    let port;
                    if (this.port == null) {
                        port = 1812;
                    } else {
                        port = this.port;
                    }

                    const { radius } = await import("@/server/radius");
                    const resp = await radius(
                        this.hostname,
                        this.radiusUsername,
                        this.radiusPassword,
                        this.radiusCalledStationId,
                        this.radiusCallingStationId,
                        this.radiusSecret,
                        port,
                        this.timeout * 1000 * 0.5
                    );

                    model.msg = resp.code;
                    model.status = UP;
                    model.ping = dayjs().valueOf() - startTime;
                } else if (this.type in server.monitorTypeList) {
                    let startTime = dayjs().valueOf();
                    const monitorType = await server.getMonitorType(this.type);
                    if (!monitorType) {
                        throw new CheckError("Unknown Monitor Type");
                    }
                    await monitorType.check(this, model, server, heartbeatData);

                    if (!monitorType.allowCustomStatus && model.status !== UP) {
                        throw new CheckError(
                            "The monitor implementation is incorrect, non-UP error must throw error inside check()"
                        );
                    }

                    if (model.ping === undefined || model.ping === null) {
                        model.ping = dayjs().valueOf() - startTime;
                    }
                } else if (this.type === "kafka-producer") {
                    let startTime = dayjs().valueOf();

                    const { kafkaProducerAsync } = await import("@/server/kafka");
                    model.msg = await kafkaProducerAsync(
                        parseJsonSetting(this.kafkaProducerBrokers),
                        this.kafkaProducerTopic,
                        this.kafkaProducerMessage,
                        {
                            allowAutoTopicCreation: this.kafkaProducerAllowAutoTopicCreation,
                            ssl: this.kafkaProducerSsl,
                            clientId: `iglo.monitor/${version}`,
                            interval: this.interval,
                            timeout: this.timeout,
                            connectionTimeout: this.timeout,
                        },
                        parseJsonSetting(this.kafkaProducerSaslOptions)
                    );
                    model.status = UP;
                    model.ping = dayjs().valueOf() - startTime;
                } else {
                    throw new CheckError("Unknown Monitor Type");
                }

                if (this.isUpsideDown()) {
                    model.status = flipStatus(model.status);

                    if (model.status === DOWN) {
                        throw new CheckError("Flip UP to DOWN");
                    }
                }

                retries = 0;
            } catch (error) {
                if (error?.name === "CanceledError") {
                    model.msg = `timeout by AbortSignal (${this.timeout}s)`;
                } else {
                    model.msg = describeConnectionError(
                        error,
                        secretsOfMonitor(this),
                        hostOf(this.databaseConnectionString || this.url)
                    );
                }

                if (this.getSaveErrorResponse() && error?.response?.data !== undefined) {
                    await this.saveResponseData(model, error.response.data);
                }

                // If UP come in here, it must be upside down mode
                // Just reset the retries
                if (this.isUpsideDown() && model.status === UP) {
                    retries = 0;
                } else if (this.type === "json-query" && this.retry_only_on_status_code_failure) {
                    // For json-query monitors with retry_only_on_status_code_failure enabled,
                    // only retry if the error is NOT from JSON query evaluation
                    // JSON query errors have the message "JSON query does not pass..."
                    const isJsonQueryError =
                        typeof error.message === "string" && error.message.includes("JSON query does not pass");

                    if (isJsonQueryError) {
                        // Don't retry on JSON query failures, mark as DOWN immediately
                        retries = 0;
                    } else if (this.maxretries > 0 && retries < this.maxretries) {
                        retries++;
                        model.status = PENDING;
                    } else {
                        // Continue counting retries during DOWN
                        retries++;
                    }
                } else {
                    // General retry logic for all other monitor types
                    if (this.maxretries > 0 && retries < this.maxretries) {
                        retries++;
                        model.status = PENDING;
                    } else {
                        // Continue counting retries during DOWN
                        retries++;
                    }
                }
            }

            model.retries = retries;

            if (isStale()) {
                return;
            }

            if (model.status !== MAINTENANCE && Boolean(this.domainExpiryNotification)) {
                try {
                    const { default: DomainExpiry } = await import("@/server/model/domain_expiry");
                    const supportInfo = await DomainExpiry.checkSupport(this, server.settings);
                    const domainExpiryDate = await DomainExpiry.checkExpiry(supportInfo.domain, server);
                    if (domainExpiryDate && (await Monitor.isParentActive(this.id, store))) {
                        DomainExpiry.sendNotifications(
                            server,
                            supportInfo.domain,
                            (await Monitor.getNotificationList(this, store)) || [],
                            this.id
                        ).catch((error: unknown) => {
                            log.error("domain_expiry", `Cannot send the domain alerts of ${this.name}:`, error);
                        });
                    } else {
                        log.debug("monitor", `Failed getting expiration date for domain ${supportInfo.domain}`);
                    }
                } catch (error) {
                    if (
                        error.message === "domain_expiry_unsupported_unsupported_tld_no_rdap_endpoint" &&
                        Boolean(this.domainExpiryNotification)
                    ) {
                        log.warn(
                            "domain_expiry",
                            `Domain expiry unsupported for '.${error.meta.publicSuffix}' because its RDAP endpoint is not listed in the IANA database.`
                        );
                    }
                }
            }

            if (isStale()) {
                return;
            }

            const uptimeCalculator = await runHeartbeatWrite(signal, () =>
                heartbeatData.runOperation(this.id, async () => {
                    if (isStale()) {
                        return null;
                    }
                    if (this.type === "push") {
                        previousBeat = await heartbeatData.latest(this.id);
                        retries = previousBeat?.retries || 0;
                        isFirstBeat = !previousBeat;
                        model = heartbeatData.store.createModel("heartbeat");
                        model.monitor_id = this.id;
                        model.time = heartbeatData.store.isoDateTimeMillis(dayjs.utc());
                        model.status = this.isUpsideDown() ? UP : DOWN;
                        model.downCount = previousBeat?.downCount || 0;

                        if (await Monitor.isUnderMaintenance(heartbeatData.store, this.id, server)) {
                            model.msg = "Monitor under maintenance";
                            model.status = MAINTENANCE;
                            retries = 0;
                        } else {
                            const bufferTime = 1000;
                            if (previousBeat) {
                                const msSinceLastBeat = dayjs.utc().valueOf() - dayjs.utc(previousBeat.time).valueOf();
                                const expectedStatus = this.isUpsideDown() ? DOWN : UP;
                                if (
                                    previousBeat.status === expectedStatus &&
                                    msSinceLastBeat <= beatInterval * 1000 + bufferTime
                                ) {
                                    retries = 0;
                                    const timeout = Math.max(
                                        bufferTime,
                                        beatInterval * 1000 - msSinceLastBeat + bufferTime
                                    );
                                    this.scheduleHeartbeat(safeBeat, timeout);
                                    return null;
                                }
                                model.duration = Math.round(msSinceLastBeat / 1000);
                            } else {
                                model.duration = beatInterval;
                            }
                            model.msg = "No heartbeat in the time window";
                            if (this.isUpsideDown() && model.status === UP) {
                                retries = 0;
                            } else if (this.maxretries > 0 && retries < this.maxretries) {
                                retries++;
                                model.status = PENDING;
                            } else {
                                retries++;
                            }
                        }
                        model.retries = retries;
                    }

                    log.debug("monitor", `[${this.name}] Check isImportant`);
                    const isImportant = Monitor.isImportantBeat(isFirstBeat, previousBeat?.status, model.status);
                    let shouldNotify = false;
                    let notificationsToSend;
                    model.downCount = 0;

                    if (isImportant) {
                        model.important = true;
                        if (Monitor.isImportantForNotification(isFirstBeat, previousBeat?.status, model.status)) {
                            shouldNotify = true;
                        } else {
                            log.debug(
                                "monitor",
                                `[${this.name}] will not sendNotification because it is (or was) under maintenance`
                            );
                        }
                    } else {
                        model.important = false;
                        if (model.status === DOWN) {
                            notificationsToSend = await Monitor.getNotificationListForResend(
                                this,
                                heartbeatData.store,
                                model.time,
                                this.type === "push" ? PUSH_RESEND_TOLERANCE_MS : RESEND_SCHEDULER_TOLERANCE_MS
                            );
                        }
                        if (notificationsToSend?.length) {
                            log.debug("monitor", `[${this.name}] sendNotification again`);
                            shouldNotify = true;
                        }
                    }

                    if (model.status === UP) {
                        log.debug(
                            "monitor",
                            `Monitor #${this.id} '${this.name}': Successful Response: ${model.ping} ms | Interval: ${beatInterval} seconds | Type: ${this.type}`
                        );
                    } else if (model.status === PENDING) {
                        if (this.retryInterval > 0) {
                            beatInterval = this.retryInterval;
                        }
                        log.warn(
                            "monitor",
                            `Monitor #${this.id} '${this.name}': Pending: ${model.msg} | Max retries: ${this.maxretries} | Retry: ${retries} | Retry Interval: ${beatInterval} seconds | Type: ${this.type}`
                        );
                    } else if (model.status === MAINTENANCE) {
                        log.warn(
                            "monitor",
                            `Monitor #${this.id} '${this.name}': Under Maintenance | Type: ${this.type}`
                        );
                    } else {
                        log.warn(
                            "monitor",
                            `Monitor #${this.id} '${this.name}': Failing: ${model.msg} | Interval: ${beatInterval} seconds | Type: ${this.type}`
                        );
                    }

                    if ((await fallsAsleep()) || isStale()) {
                        return null;
                    }
                    const calculator = await heartbeatData.commitWrite(model);
                    if (isStale()) {
                        return null;
                    }

                    if (shouldNotify) {
                        log.debug("monitor", `[${this.name}] sendNotification`);
                        await Monitor.sendNotification(
                            isFirstBeat,
                            this,
                            model,
                            heartbeatData.store,
                            server,
                            notificationsToSend
                        );
                    }

                    if (isImportant) {
                        await server.sendMaintenanceListByUserID(this.user_id);
                    }

                    log.debug("monitor", `[${this.name}] Send to socket`);
                    io.to(this.user_id).emit("heartbeat", model.toJSON());
                    await Monitor.sendStats(heartbeatData, io, this.id, this.user_id, server.settings);

                    previousBeat = model;
                    return calculator;
                })
            );

            if (!uptimeCalculator) {
                return;
            }

            if (!isStale()) {
                log.debug("monitor", `[${this.name}] SetTimeout for next check.`);

                let intervalRemainingMs = Math.max(1, beatInterval * 1000 - dayjs().diff(dayjs.utc(model.time)));

                log.debug("monitor", `[${this.name}] Next heartbeat in: ${intervalRemainingMs}ms`);

                this.scheduleHeartbeat(safeBeat, intervalRemainingMs);
            } else {
                log.info("monitor", `[${this.name}] isStop = true, no next check.`);
            }
        };

        /**
         * Get a heartbeat and handle errors7
         * @returns {void}
         */
        const safeBeat = async () => {
            // The shutdown stops the monitors one after the other, so the timer of a later one can still end.
            if (server.isShuttingDown) {
                return;
            }
            const heartbeatAbortController = new AbortController();
            this.activeHeartbeatAbortController = heartbeatAbortController;
            const activeHeartbeat = (async () => {
                try {
                    await beat(heartbeatAbortController.signal);
                } catch (e) {
                    if (isStale()) {
                        return;
                    }
                    console.trace(e);
                    server.recordError(e);
                    log.error("monitor", "Please report to https://github.com/iglo-tech/iglo.monitor/issues");

                    if (!isStale()) {
                        log.info("monitor", "Try to restart the monitor");
                        this.scheduleHeartbeat(safeBeat, this.interval * 1000);
                    }
                }
            })();
            this.activeHeartbeat = activeHeartbeat;
            return activeHeartbeat.finally(() => {
                if (this.activeHeartbeat === activeHeartbeat) {
                    this.activeHeartbeat = null;
                }
                if (this.activeHeartbeatAbortController === heartbeatAbortController) {
                    this.activeHeartbeatAbortController = null;
                }
            });
        };

        // Delay Push Type
        if (this.type === "push") {
            // Marked before its first check, so that a group that resumes earlier gives it a full interval too.
            if (!(await Monitor.isParentActive(this.id, store))) {
                this.isAsleep = true;
            }
            if (isStale()) {
                return;
            }
            this.scheduleHeartbeat(() => {
                safeBeat();
            }, this.interval * 1000);
        } else if (firstDelay > 0) {
            this.scheduleHeartbeat(safeBeat, firstDelay);
        } else {
            safeBeat();
        }
    }

    /**
     * Schedule the next heartbeat after clearing any pending heartbeat timer.
     * @param {Function} callback Timer callback
     * @param {number} delay Delay in milliseconds
     * @returns {void}
     */
    scheduleHeartbeat(callback, delay) {
        this.clearHeartbeatTimer();
        const safeDelay = runtimeNumber(delay, MIN_INTERVAL_SECOND * 1000, {
            min: 1,
            max: MAX_INTERVAL_SECOND * 1000,
        });
        this.heartbeatInterval = setTimeout(callback, safeDelay);
    }

    /**
     * Clear any scheduled heartbeat timer.
     * @returns {void}
     */
    clearHeartbeatTimer() {
        if (this.heartbeatInterval) {
            clearTimeout(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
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
     * Stop monitor
     * @returns {Promise<void>}
     */
    async stop() {
        this.clearHeartbeatTimer();
        this.isStop = true;
        this.isAsleep = false;
        this.heartbeatGeneration = (this.heartbeatGeneration || 0) + 1;
        this.activeHeartbeatAbortController?.abort(new Error("Monitor stopped"));

        if (this.activeHeartbeat) {
            await this.activeHeartbeat;
        }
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
     * Store TLS info to database
     * @param {object} checkCertificateResult Certificate to update
     * @returns {Promise<object>} Updated certificate
     */
    async updateTlsInfo(checkCertificateResult, store) {
        let tlsInfoModel = await store.findOne("monitor_tls_info", "monitor_id = ?", [this.id]);

        if (tlsInfoModel == null) {
            tlsInfoModel = store.createModel("monitor_tls_info");
            tlsInfoModel.monitor_id = this.id;
        } else {
            // Clear sent history if the cert changed.
            try {
                let oldCertInfo = JSON.parse(tlsInfoModel.info_json);

                let isValidObjects =
                    oldCertInfo && oldCertInfo.certInfo && checkCertificateResult && checkCertificateResult.certInfo;

                if (isValidObjects) {
                    if (oldCertInfo.certInfo.fingerprint256 !== checkCertificateResult.certInfo.fingerprint256) {
                        log.debug("monitor", "Resetting sent_history");
                        await store.exec(
                            "DELETE FROM notification_sent_history WHERE type = 'certificate' AND monitor_id = ?",
                            [this.id]
                        );
                    } else {
                        log.debug("monitor", "No need to reset sent_history");
                        log.debug("monitor", oldCertInfo.certInfo.fingerprint256);
                        log.debug("monitor", checkCertificateResult.certInfo.fingerprint256);
                    }
                } else {
                    log.debug("monitor", "Not valid object");
                }
            } catch (e) {}
        }

        tlsInfoModel.info_json = JSON.stringify(checkCertificateResult);
        await store.saveModel(tlsInfoModel);

        return checkCertificateResult;
    }

    /**
     * Send statistics to clients
     * @param {Server} io Socket server instance
     * @param {number} monitorID ID of monitor to send
     * @param {number} userID ID of user to send to
     * @returns {void}
     */
    static async sendStats(heartbeatData, io, monitorID, userID, settings) {
        const hasClients = getTotalClientInRoom(io, userID) > 0;

        if (hasClients) {
            const stats = await heartbeatData.stats(monitorID);
            // Send 24 hour average ping
            let data24h = stats.day;
            io.to(userID).emit(
                "avgPing",
                monitorID,
                data24h.avgPing === null ? null : Number(data24h.avgPing.toFixed(2))
            );

            // Send 24 hour uptime
            io.to(userID).emit("uptime", monitorID, 24, data24h.uptime);

            // Send 30 day uptime
            let data30d = stats.month;
            io.to(userID).emit("uptime", monitorID, 720, data30d.uptime);

            // Send 1-year uptime
            let data1y = stats.year;
            io.to(userID).emit("uptime", monitorID, "1y", data1y.uptime);

            // Send Cert Info
            await Monitor.sendCertInfo(heartbeatData.store, io, monitorID, userID);

            // Send domain info
            await Monitor.sendDomainInfo(heartbeatData.store, settings, io, monitorID, userID);
        } else {
            log.debug("monitor", "No clients in the room, no need to send stats");
        }
    }

    /**
     * Send certificate information to client
     * @param {Server} io Socket server instance
     * @param {number} monitorID ID of monitor to send
     * @param {number} userID ID of user to send to
     * @returns {void}
     */
    static async sendCertInfo(store, io, monitorID, userID) {
        let tlsInfo = await store.findOne("monitor_tls_info", "monitor_id = ?", [monitorID]);
        if (tlsInfo != null) {
            io.to(userID).emit("certInfo", monitorID, tlsInfo.info_json);
        }
    }

    /**
     * Send domain name information to client
     * @param {Server} io Socket server instance
     * @param {number} monitorID ID of monitor to send
     * @param {number} userID ID of user to send to
     * @returns {void}
     */
    static async sendDomainInfo(store, settings, io, monitorID, userID) {
        const monitor = await store.findOne("monitor", "id = ?", [monitorID]);

        try {
            const { default: DomainExpiry } = await import("@/server/model/domain_expiry");
            const supportInfo = await DomainExpiry.checkSupport(monitor, settings);
            const domain = await DomainExpiry.findByDomainNameOrCreate(supportInfo.domain, store);
            if (domain?.expiry) {
                io.to(userID).emit("domainInfo", monitorID, domain.daysRemaining, dayjs.utc(domain.expiry).toDate());
            }
        } catch (e) {}
    }

    /**
     * Has status of monitor changed since last beat?
     * @param {boolean} isFirstBeat Is this the first beat of this monitor?
     * @param {const} previousBeatStatus Status of the previous beat
     * @param {const} currentBeatStatus Status of the current beat
     * @returns {boolean} True if is an important beat else false
     */
    static isImportantBeat(isFirstBeat, previousBeatStatus, currentBeatStatus) {
        // * ? -> ANY STATUS = important [isFirstBeat]
        // UP -> PENDING = not important
        // * UP -> DOWN = important
        // UP -> UP = not important
        // PENDING -> PENDING = not important
        // * PENDING -> DOWN = important
        // PENDING -> UP = not important
        // DOWN -> PENDING = this case not exists
        // DOWN -> DOWN = not important
        // * DOWN -> UP = important
        // MAINTENANCE -> MAINTENANCE = not important
        // * MAINTENANCE -> UP = important
        // * MAINTENANCE -> DOWN = important
        // * DOWN -> MAINTENANCE = important
        // * UP -> MAINTENANCE = important
        return (
            isFirstBeat ||
            (previousBeatStatus === DOWN && currentBeatStatus === MAINTENANCE) ||
            (previousBeatStatus === UP && currentBeatStatus === MAINTENANCE) ||
            (previousBeatStatus === MAINTENANCE && currentBeatStatus === DOWN) ||
            (previousBeatStatus === MAINTENANCE && currentBeatStatus === UP) ||
            (previousBeatStatus === UP && currentBeatStatus === DOWN) ||
            (previousBeatStatus === DOWN && currentBeatStatus === UP) ||
            (previousBeatStatus === PENDING && currentBeatStatus === DOWN)
        );
    }

    /**
     * Check whether a notification is due while its monitor remains down.
     * The interval is configured in the notification config and measured from the last attempt.
     * @param {object} notification Notification relation and config
     * @param {number|Date|object} now Current time, useful for deterministic tests
     * @param {number} toleranceMs Allowed early timer jitter for scheduled beats
     * @returns {boolean} True when a resend is due
     */
    static isResendDue(notification, now = dayjs.utc(), toleranceMs = 0) {
        let config = notification;
        if (typeof notification?.config === "string") {
            try {
                config = JSON.parse(notification.config);
            } catch {
                return false;
            }
        }

        const resendInterval = Number(
            notification?.resendInterval ??
                notification?.resend_interval ??
                config?.resendInterval ??
                config?.resend_interval
        );
        if (!Number.isSafeInteger(resendInterval) || resendInterval <= 0) {
            return false;
        }

        const attemptAt = notification?.last_notification_attempt_at;
        const elapsedMs = attemptAt ? dayjs.utc(now).diff(dayjs.utc(attemptAt)) : NaN;
        return !Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs + toleranceMs >= resendInterval * 60_000;
    }

    static async recordNotificationAttempt(notification, store, attemptedAt, deliveredAt = null) {
        try {
            const updated = await store.getRow(
                `UPDATE monitor_notification
                 SET last_notification_attempt_at = ?,
                     last_notification_at = COALESCE(?, last_notification_at)
                 WHERE id = ?
                 RETURNING id`,
                [attemptedAt, deliveredAt, notification.monitor_notification_id]
            );
            return updated !== null;
        } catch (error) {
            log.error(
                "monitor",
                `Cannot persist notification timing for relation ${notification.monitor_notification_id}`
            );
            log.error("monitor", error);
            return false;
        }
    }

    /**
     * Is this beat important for notifications?
     * @param {boolean} isFirstBeat Is this the first beat of this monitor?
     * @param {const} previousBeatStatus Status of the previous beat
     * @param {const} currentBeatStatus Status of the current beat
     * @returns {boolean} True if is an important beat else false
     */
    static isImportantForNotification(isFirstBeat, previousBeatStatus, currentBeatStatus) {
        // * ? -> ANY STATUS = important [isFirstBeat]
        // UP -> PENDING = not important
        // * UP -> DOWN = important
        // UP -> UP = not important
        // PENDING -> PENDING = not important
        // * PENDING -> DOWN = important
        // PENDING -> UP = not important
        // DOWN -> PENDING = this case not exists
        // DOWN -> DOWN = not important
        // * DOWN -> UP = important
        // MAINTENANCE -> MAINTENANCE = not important
        // MAINTENANCE -> UP = not important
        // * MAINTENANCE -> DOWN = important
        // DOWN -> MAINTENANCE = not important
        // UP -> MAINTENANCE = not important
        return (
            isFirstBeat ||
            (previousBeatStatus === MAINTENANCE && currentBeatStatus === DOWN) ||
            (previousBeatStatus === UP && currentBeatStatus === DOWN) ||
            (previousBeatStatus === DOWN && currentBeatStatus === UP) ||
            (previousBeatStatus === PENDING && currentBeatStatus === DOWN)
        );
    }

    /**
     * Send a notification about a monitor
     * @param {boolean} isFirstBeat Is this beat the first of this monitor?
     * @param {Monitor} monitor The monitor to send a notification about
     * @param {import("@/server/model/heartbeat")} model Status information about monitor
     * @param {object[]|undefined} notificationsToSend Optional pre-filtered notification relations
     * @returns {Promise<{attempted: boolean, sent: boolean}>} Notification delivery result
     */
    static async sendNotification(isFirstBeat, monitor, model, store, server, notificationsToSend) {
        if (!(await Monitor.isParentActive(monitor.id, store))) {
            return { attempted: false, sent: false };
        }
        if (isFirstBeat && model.status !== DOWN) {
            return { attempted: false, sent: false };
        }

        const notificationList = notificationsToSend ?? ((await Monitor.getNotificationList(monitor, store)) || []);
        if (notificationList.length === 0) {
            return { attempted: false, sent: false };
        }

        let text;
        if (model.status === UP) {
            text = "✅ Up";
        } else {
            text = "🔴 Down";
        }

        let msg = `[${monitor.name}] [${text}] ${model.msg}`;

        const heartbeatJSON = await model.toJSONAsync({ decodeResponse: true });
        const monitorData = [{ id: monitor.id, active: monitor.active, name: monitor.name }];
        const preloadData = await Monitor.preparePreloadData(store, monitorData, server);
        // Prevent if the msg is undefined, notifications such as Discord cannot send out.
        if (!heartbeatJSON["msg"]) {
            heartbeatJSON["msg"] = "N/A";
        }

        // Also provide the time in server timezone
        heartbeatJSON["timezone"] = await server.getTimezone();
        heartbeatJSON["timezoneOffset"] = server.getTimezoneOffset();
        heartbeatJSON["localDateTime"] = dayjs
            .utc(heartbeatJSON["time"])
            .tz(heartbeatJSON["timezone"])
            .format(SQL_DATETIME_FORMAT);

        // Calculate downtime tracking information when service comes back up
        // This makes downtime information available to all notification providers
        if (model.status === UP && monitor.id) {
            try {
                // Filter by important = 1 to get the state transition heartbeat (e.g. UP→DOWN),
                // not the most recent DOWN heartbeat which would be the last check before recovery.
                const lastDownHeartbeat = await store.getRow(
                    "SELECT time FROM heartbeat WHERE monitor_id = ? AND status = ? AND important = 1 ORDER BY time DESC LIMIT 1",
                    [monitor.id, DOWN]
                );

                if (lastDownHeartbeat && lastDownHeartbeat.time) {
                    heartbeatJSON["lastDownTime"] = lastDownHeartbeat.time;
                }
            } catch (error) {
                // If we can't calculate downtime, just continue without it
                // Silently fail to avoid disrupting notification sending
                log.debug("monitor", `[${monitor.name}] Could not calculate downtime information: ${error.message}`);
            }
        }

        const attemptedAt = model.time;
        const isRepeat = notificationsToSend !== undefined;
        let attempted = false;
        let sent = false;
        for (const notification of notificationList) {
            // Reserve repeats before delivery so a write failure cannot resend on every check.
            if (isRepeat && !(await Monitor.recordNotificationAttempt(notification, store, attemptedAt))) {
                continue;
            }

            attempted = true;
            let deliveredAt = null;
            try {
                await Notification.send(
                    server.notificationProviderRegistry,
                    parseJsonSetting(notification.config),
                    msg,
                    monitor.toJSON(preloadData, false),
                    heartbeatJSON
                );
                deliveredAt = store.isoDateTimeMillis(dayjs.utc());
                sent = true;
            } catch (e) {
                log.error("monitor", "Cannot send notification to " + notification.name);
                log.error("monitor", e);
            }

            if (!isRepeat || deliveredAt !== null) {
                await Monitor.recordNotificationAttempt(notification, store, attemptedAt, deliveredAt);
            }
        }

        return { attempted, sent };
    }

    /**
     * Get notification relations whose configured resend interval has elapsed.
     * @param {Monitor} monitor Monitor to check
     * @returns {Promise<LooseObject<any>[]>} Due notification relations
     */
    static async getNotificationListForResend(monitor, store, now = dayjs.utc(), toleranceMs = 0) {
        const notificationList = (await Monitor.getNotificationList(monitor, store)) || [];
        return notificationList.filter((notification) => Monitor.isResendDue(notification, now, toleranceMs));
    }

    /**
     * Get list of notification providers for a given monitor
     * @param {Monitor} monitor Monitor to get notification providers for
     * @returns {Promise<LooseObject<any>[]>} List of notifications
     */
    static async getNotificationList(monitor, store) {
        let notificationList = await store.getAll(
            `SELECT notification.*, monitor_notification.id AS monitor_notification_id,
                    monitor_notification.last_notification_at,
                    monitor_notification.last_notification_attempt_at
             FROM (
                 SELECT MIN(id) AS id, notification_id
                 FROM monitor_notification
                 WHERE monitor_id = ?
                 GROUP BY notification_id
             ) AS links
             JOIN monitor_notification ON monitor_notification.id = links.id
             JOIN notification ON notification.id = links.notification_id
             ORDER BY links.id`,
            [monitor.id]
        );
        return notificationList;
    }

    /**
     * Send a certificate notification when certificate expires in less
     * than target days
     * @param {string} certCN  Common Name attribute from the certificate subject
     * @param {string} certType  certificate type
     * @param {number} daysRemaining Number of days remaining on certificate
     * @param {number} targetDays Number of days to alert after
     * @param {LooseObject<any>[]} notificationList List of notification providers
     * @returns {Promise<void>}
     */
    async sendCertNotificationByTargetDays(
        certCN,
        certType,
        daysRemaining,
        targetDays,
        notificationList,
        providerRegistry,
        store
    ) {
        if (!(await Monitor.isParentActive(this.id, store))) {
            return;
        }

        let row = await store.getRow(
            "SELECT * FROM notification_sent_history WHERE type = ? AND monitor_id = ? AND days <= ?",
            ["certificate", this.id, targetDays]
        );

        // Sent already, no need to send again
        if (row) {
            log.debug("monitor", "Sent already, no need to send again");
            return;
        }

        let sent = false;
        log.debug("monitor", "Send certificate notification");

        for (let notification of notificationList) {
            try {
                log.debug("monitor", "Sending to " + notification.name);
                await Notification.send(
                    providerRegistry,
                    parseJsonSetting(notification.config),
                    `[${this.name}][${this.url}] ${certType} certificate ${certCN} will expire in ${daysRemaining} days`
                );
                sent = true;
            } catch (e) {
                log.error("monitor", "Cannot send cert notification to " + notification.name);
                log.error("monitor", e);
            }
        }

        if (sent) {
            await store.exec("INSERT INTO notification_sent_history (type, monitor_id, days) VALUES(?, ?, ?)", [
                "certificate",
                this.id,
                targetDays,
            ]);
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
    static async isUnderMaintenance(store, monitorID, server) {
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
     * Get which of the monitors are under maintenance, themselves or through a group above them
     * @param {number[]} monitorIDs IDs of monitors to check
     * @param {object} tree Groups of the monitors
     * @returns {Promise<Set<number>>} IDs of the monitors under maintenance
     */
    static async getMonitorsUnderMaintenance(store, monitorIDs, tree, server) {
        const links = await store.getAll("SELECT monitor_id, maintenance_id FROM monitor_maintenance");
        const running = new Set();
        for (const id of new Set(links.map((link) => link.maintenance_id))) {
            if (await server.getMaintenance(id)?.isUnderMaintenance(server)) {
                running.add(id);
            }
        }
        const maintained = new Set(
            links.filter((link) => running.has(link.maintenance_id)).map((link) => link.monitor_id)
        );
        return new Set(monitorIDs.filter((id) => [id, ...tree.groupIDs(id)].some((group) => maintained.has(group))));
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

        // Validate JSON fields to prevent invalid JSON from being stored in database
        if (this.kafkaProducerBrokers) {
            try {
                parseJsonSetting(this.kafkaProducerBrokers);
            } catch (e) {
                throw new Error(`Kafka Producer Brokers must be valid JSON: ${e.message}`);
            }
        }

        if (this.kafkaProducerSaslOptions) {
            try {
                parseJsonSetting(this.kafkaProducerSaslOptions);
            } catch (e) {
                throw new Error(`Kafka Producer SASL Options must be valid JSON: ${e.message}`);
            }
        }

        if (this.rabbitmqNodes) {
            try {
                parseJsonSetting(this.rabbitmqNodes);
            } catch (e) {
                throw new Error(`RabbitMQ Nodes must be valid JSON: ${e.message}`);
            }
        }

        if (this.conditions) {
            try {
                parseJsonSetting(this.conditions);
            } catch (e) {
                throw new Error(`Conditions must be valid JSON: ${e.message}`);
            }
        }

        if (this.headers) {
            try {
                parseJsonSetting(this.headers);
            } catch (e) {
                throw new Error(`Headers must be valid JSON: ${e.message}`);
            }
        }

        if (this.accepted_statuscodes_json) {
            try {
                parseJsonSetting(this.accepted_statuscodes_json);
            } catch (e) {
                throw new Error(`Accepted status codes must be valid JSON: ${e.message}`);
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
     * Gets monitor notification of multiple monitor, without links of old databases to deleted notifications
     * @param {Array} monitorIDs IDs of monitor to get
     * @returns {Promise<LooseObject<any>>} object
     */
    static async getMonitorNotification(store, monitorIDs) {
        return await store.getAll(
            `
            SELECT monitor_notification.monitor_id, monitor_notification.notification_id
            FROM monitor_notification
            JOIN notification ON notification.id = monitor_notification.notification_id
            WHERE monitor_notification.monitor_id IN (${monitorIDs.map(() => "?").join(",")})
        `,
            monitorIDs
        );
    }

    /**
     * Gets monitor tags of multiple monitor
     * @param {Array} monitorIDs IDs of monitor to get
     * @returns {Promise<LooseObject<any>>} object
     */
    static async getMonitorTag(store, monitorIDs) {
        return await store.getAll(
            `
            SELECT monitor_tag.monitor_id, monitor_tag.tag_id, monitor_tag.value, tag.name, tag.color
            FROM monitor_tag
            JOIN tag ON monitor_tag.tag_id = tag.id
            WHERE monitor_tag.monitor_id IN (${monitorIDs.map(() => "?").join(",")})
        `,
            monitorIDs
        );
    }

    /**
     * prepare preloaded data for efficient access
     * @param {Array} monitorData IDs & active field of monitor to get
     * @returns {Promise<LooseObject<any>>} object
     */
    static async preparePreloadData(store, monitorData, server) {
        const notificationsMap = new Map();
        const tagsMap = new Map();
        const maintenanceStatusMap = new Map();
        const childrenIDsMap = new Map();
        const activeStatusMap = new Map();
        const forceInactiveMap = new Map();
        const pathsMap = new Map();
        let inLoop = new Set();

        if (monitorData.length > 0) {
            const monitorIDs = monitorData.map((monitor) => monitor.id);
            const tree = await readMonitorTree(store);
            inLoop = new Set(monitorIDs.filter((id) => tree.isInLoop(id)));
            const notifications = await Monitor.getMonitorNotification(store, monitorIDs);
            const tags = await Monitor.getMonitorTag(store, monitorIDs);
            const maintained = await Monitor.getMonitorsUnderMaintenance(store, monitorIDs, tree, server);

            notifications.forEach((row) => {
                if (!notificationsMap.has(row.monitor_id)) {
                    notificationsMap.set(row.monitor_id, {});
                }
                notificationsMap.get(row.monitor_id)[row.notification_id] = true;
            });

            tags.forEach((row) => {
                if (!tagsMap.has(row.monitor_id)) {
                    tagsMap.set(row.monitor_id, []);
                }
                tagsMap.get(row.monitor_id).push({
                    tag_id: row.tag_id,
                    monitor_id: row.monitor_id,
                    value: row.value,
                    name: row.name,
                    color: row.color,
                });
            });

            for (const { id, active, name } of monitorData) {
                const isRunnable = tree.isRunnable(id);
                maintenanceStatusMap.set(id, maintained.has(id));
                childrenIDsMap.set(id, tree.descendantIDs(id));
                activeStatusMap.set(id, active === 1 && isRunnable);
                forceInactiveMap.set(id, !isRunnable);
                pathsMap.set(id, [...tree.groupNames(id), name]);
            }
        }

        return {
            notifications: notificationsMap,
            tags: tagsMap,
            maintenanceStatus: maintenanceStatusMap,
            childrenIDs: childrenIDsMap,
            activeStatus: activeStatusMap,
            forceInactive: forceInactiveMap,
            paths: pathsMap,
            inLoop,
        };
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
     * Gets recursive all child ids
     * @param {number} monitorID ID of the monitor to get
     * @returns {Promise<Array>} IDs of all children
     */
    static async getAllChildrenIDs(monitorID, store): Promise<Array<number>> {
        return (await readMonitorTree(store)).descendantIDs(monitorID);
    }

    /**
     * Unlinks all children of the group monitor
     * @param {number} groupID ID of group to remove children of
     * @returns {Promise<void>}
     */
    static async unlinkAllChildren(store, groupID) {
        return await store.exec("UPDATE `monitor` SET parent = ? WHERE parent = ? ", [null, groupID]);
    }

    /**
     * Delete a monitor from the system
     * @param {number} monitorID ID of the monitor to delete
     * @param {number} userID ID of the user who owns the monitor
     * @returns {Promise<void>}
     */
    static async deleteMonitor(store, server, monitorID, userID) {
        // Stop the monitor if it's running and belongs to the user
        if (server.monitorList[monitorID]?.user_id === userID) {
            await server.monitorList[monitorID].stop();
            delete server.monitorList[monitorID];
        }

        // Delete from database
        await store.exec("DELETE FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]);
    }

    /**
     * Recursively delete a monitor and all its descendants
     * @param {number} monitorID ID of the monitor to delete
     * @param {number} userID ID of the user who owns the monitor
     * @returns {Promise<void>}
     */
    static async deleteMonitorRecursively(store, server, monitorID, userID) {
        // Check if this monitor is a group
        const monitor = await store.findOne("monitor", " id = ? AND user_id = ? ", [monitorID, userID]);

        if (monitor && monitor.type === "group") {
            // Get all children and delete them recursively
            const children = await Monitor.getChildren(monitorID, store);
            if (children && children.length > 0) {
                for (const child of children) {
                    await Monitor.deleteMonitorRecursively(store, server, child.id, userID);
                }
            }
        }

        // Delete the monitor itself
        await Monitor.deleteMonitor(store, server, monitorID, userID);
    }

    /**
     * Checks recursive if parent (ancestors) are active
     * @param {number} monitorID ID of the monitor to get
     * @returns {Promise<boolean>} Is the parent monitor active?
     */
    static async isParentActive(monitorID, store) {
        return areGroupsActive(store, monitorID);
    }

    /**
     * Store TLS certificate information and check for expiry
     * @param {object} tlsInfo Information about the TLS connection
     * @returns {Promise<void>}
     */
    async handleTlsInfo(tlsInfo, providerRegistry, settings, store) {
        if (!rootCertificates) {
            const { rootCertificatesFingerprints } = await import("@/server/tls-cert");
            rootCertificates ??= rootCertificatesFingerprints();
        }
        this.rootCertificates = rootCertificates;
        await this.updateTlsInfo(tlsInfo, store);

        if (!this.getIgnoreTls() && this.isEnabledExpiryNotification()) {
            log.debug("monitor", `[${this.name}] call checkCertExpiryNotifications`);
            const { checkCertExpiryNotifications } = await import("@/server/tls-cert");
            await checkCertExpiryNotifications(store, settings, this, tlsInfo, providerRegistry);
        }
    }
}

export default Monitor;
