import { join } from "node:path";
import { monitorBooleanColumns, monitorPropertyColumns } from "@/db/schema/column-metadata";
import { belongsToOtherAccount } from "@/server/account-ownership";
import type { OwnedTable } from "@/server/account-ownership";
import { isHttpUrl } from "@/server/http-client";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import jwt from "@/server/jwt";
import { log } from "@/server/logger";
import Monitor from "@/server/model/monitor";
import { saveMonitor } from "@/server/monitor-tree";
import { resolveCoreHttpProxy } from "@/server/proxy-validation";
import { checkLogin } from "@/server/socket-auth";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { Settings } from "@/server/settings";
import type { StoredModel } from "@/server/sqlite-model";
import type { SQLiteStore, StoreTransaction } from "@/server/sqlite-store";
import { usesDockerTls } from "@/util/docker-url";

type MonitorSocket = {
    userID: number | null;
    on(event: string, listener: (...args: never[]) => Promise<void>): void;
};

type MonitorError = Error & { msgi18n?: boolean; meta?: unknown };

type MonitorAck = (result: Record<string, unknown>) => void;

type MonitorPayload = Record<string, unknown> & {
    type: string;
    parent: number | null;
    accepted_statuscodes?: Array<unknown>;
    notificationIDList?: Record<string, unknown>;
};

/** The store or a transaction. */
type Reader = Pick<SQLiteStore, "getCell">;

/** Every name of the columns: the store accepts a column name and its name in camel case. */
function namesOf(columns: Set<string>): Array<string> {
    const pairs = Object.entries<string>(monitorPropertyColumns).filter(([, column]) => columns.has(column));
    return [...new Set([...columns, ...pairs.flat()])];
}

/** Fields that must have a value and that no other check refuses. Left out, they keep the default or stored value. */
const REQUIRED_FIELDS = namesOf(
    new Set([
        "method",
        "mqtt_check_type",
        "packet_size",
        "ping_count",
        "ping_per_request_timeout",
        "screenshot_delay",
        "ws_subprotocol",
    ])
);

/** A group has a list of conditions of its own. */
function areConditions(value: unknown): boolean {
    return (
        Array.isArray(value) &&
        value.every(
            (condition: { type?: unknown; children?: unknown } | null) =>
                typeof condition === "object" &&
                condition !== null &&
                !Array.isArray(condition) &&
                (condition.type !== "group" || areConditions(condition.children))
        )
    );
}

function validateRequiredFields(monitor: MonitorPayload, required: Array<string>): void {
    const missing = required.find((field) => monitor[field] === null);
    if (missing !== undefined) {
        throw new Error(`${missing} must not be null`);
    }
    const { accepted_statuscodes: codes, conditions } = monitor;
    if (conditions !== undefined && conditions !== null && !areConditions(conditions)) {
        throw new Error("conditions must be a list of conditions");
    }
    if (codes === undefined) {
        // The column name would skip the checks below.
        if (monitor.accepted_statuscodes_json !== undefined) {
            throw new Error("accepted_statuscodes_json is not accepted, send a list as accepted_statuscodes");
        }
        return;
    }
    if (!Array.isArray(codes)) {
        throw new Error("accepted_statuscodes must be a list");
    }
    if (!codes.every((code) => typeof code === "string")) {
        throw new Error("Accepted status codes are not all strings");
    }
}

const ON_OFF_FIELDS = namesOf(monitorBooleanColumns);

/** Values of an on/off field. Any other, such as the text "false", would be stored as on. */
const ON_OFF_VALUES = new Set<unknown>([true, false, 1, 0, null, undefined]);

function validateOnOffFields(monitor: MonitorPayload, fields: Array<string>): void {
    const invalid = fields.find((field) => !ON_OFF_VALUES.has(monitor[field]));
    if (invalid !== undefined) {
        throw new Error(`${invalid} must be true or false`);
    }
}

const HTTP_URL_MONITOR_TYPES = new Set(["http", "keyword", "json-query"]);

function hasHttpUrl(value: unknown): boolean {
    const url = typeof value === "string" ? URL.parse(value) : null;
    return url !== null && isHttpUrl(url);
}

function validateMonitorUrl(monitor: MonitorPayload): void {
    if (HTTP_URL_MONITOR_TYPES.has(monitor.type) && !hasHttpUrl(monitor.url)) {
        throw new Error("Monitor URL must use HTTP or HTTPS");
    }
    if (
        monitor.type === "rabbitmq" &&
        Array.isArray(monitor.rabbitmqNodes) &&
        !monitor.rabbitmqNodes.every(hasHttpUrl)
    ) {
        throw new Error("RabbitMQ node URLs must use HTTP or HTTPS");
    }
}

/**
 * Whether the account may use a row. A missing row counts as one of another account: that account could create it
 * before the monitor is saved. IDs are never used again, so the answer stays true for a row that exists.
 */
async function canUse(store: Reader, table: OwnedTable, id: unknown, userID: number | null) {
    const exists = await store.getCell(`SELECT 1 FROM "${table}" WHERE id = ?`, [id]);
    return userID !== null && exists !== null && !(await belongsToOtherAccount(store, table, id, userID));
}

/** Refuses a monitor that would use something missing or of another account. An edited monitor has an ID. */
async function checkReferences(
    store: Reader,
    monitor: MonitorPayload,
    userID: number | null,
    monitorID: number | null
) {
    const { docker_host: dockerHost, parent, remote_browser: remoteBrowser } = monitor;
    if (dockerHost !== null && dockerHost !== undefined && !(await canUse(store, "docker_host", dockerHost, userID))) {
        throw new Error("docker host not found");
    }
    if (
        remoteBrowser !== null &&
        remoteBrowser !== undefined &&
        // A check uses only a browser of the account, so one without an owner is refused here too.
        !(await store.getCell("SELECT 1 FROM remote_browser WHERE id = ? AND user_id = ?", [remoteBrowser, userID]))
    ) {
        throw new Error("Remote browser not found");
    }
    if (parent !== null && parent !== undefined && !(await canUse(store, "monitor", parent, userID))) {
        throw new Error("Invalid Monitor Group");
    }
    for (const notificationID of getSelectedNotificationIDs(monitor.notificationIDList)) {
        if (
            !(await canUse(store, "notification", notificationID, userID)) &&
            !(await hasDeadLink(store, monitorID, notificationID))
        ) {
            throw new Error("notification not found");
        }
    }
}

/** A choice that the form hides, because the Docker host has no TLS, must not count once the host gets TLS. */
async function clearUnusedIgnoreTls(transaction: StoreTransaction, model: StoredModel<Monitor>) {
    if (model.type !== "docker") {
        return;
    }
    const host = await transaction.getRow("SELECT docker_type, docker_daemon FROM docker_host WHERE id = ?", [
        model.docker_host ?? null,
    ]);
    if (host === null || !usesDockerTls(String(host.docker_type), String(host.docker_daemon))) {
        model.ignoreTls = false;
    }
}

/** Old databases may link a monitor to a deleted notification. Such a monitor can still be saved. */
async function hasDeadLink(store: Reader, monitorID: number | null, notificationID: number) {
    const link = await store.getCell(
        `SELECT 1 FROM monitor_notification WHERE monitor_id = ? AND notification_id = ?
         AND notification_id NOT IN (SELECT id FROM notification)`,
        [monitorID, notificationID]
    );
    return link !== null;
}

function getSelectedNotificationIDs(notificationIDList: Record<string, unknown> | undefined) {
    return new Set(
        Object.entries(notificationIDList || {})
            .filter(([, selected]) => selected)
            .map(([notificationID]) => Number(notificationID))
            .filter((notificationID) => Number.isSafeInteger(notificationID) && notificationID > 0)
    );
}

async function checkMonitorOwner(store: SQLiteStore, monitorID: number, userID: number | null) {
    if (!(await store.getCell("SELECT 1 FROM monitor WHERE id = ? AND user_id = ?", [monitorID, userID]))) {
        throw new Error("You do not own this monitor.");
    }
}

/**
 * Update notifications for a given monitor
 * @param {number} monitorID ID of monitor to update
 * @param {number[]} notificationIDList List of new notification
 * providers to add
 * @returns {Promise<void>}
 */
async function updateMonitorNotification(
    store: StoreTransaction,
    monitorID: number,
    notificationIDList: Record<string, unknown> | undefined
) {
    const selectedNotificationIDs = getSelectedNotificationIDs(notificationIDList);
    const existingRelations = await store.getAll(
        "SELECT id, notification_id FROM monitor_notification WHERE monitor_id = ?",
        [monitorID]
    );

    for (const relation of existingRelations) {
        if (!selectedNotificationIDs.has(Number(relation.notification_id))) {
            await store.exec("DELETE FROM monitor_notification WHERE id = ?", [relation.id]);
        } else {
            selectedNotificationIDs.delete(Number(relation.notification_id));
        }
    }

    for (const notificationID of selectedNotificationIDs) {
        const relation = store.createModel("monitor_notification");
        relation.monitor_id = monitorID;
        relation.notification_id = notificationID;
        await store.saveModel(relation);
    }
}

export function monitorSocketHandler(
    socket: MonitorSocket,
    store: SQLiteStore,
    server: IgloMonitorServer,
    settings: Settings,
    heartbeatData: HeartbeatDataPlane,
    screenshotDir: string,
    monitors: Pick<MonitorLifecycleClient, "change" | "pause" | "refresh" | "remove" | "removeFromGroup" | "start">
): void {
    /** Tells the clients and the scheduler that a group above these monitors was paused, resumed, edited or removed. */
    async function refreshMonitors(userID: number | null, monitorIDs: Array<number>) {
        if (monitorIDs.length > 0) {
            await server.sendUpdateMonitorIntoList({ userID }, ...monitorIDs);
            await monitors.refresh(monitorIDs);
        }
    }

    // Add a new monitor
    socket.on("add", async (monitor: MonitorPayload, callback: MonitorAck) => {
        const { userID } = socket;
        try {
            checkLogin(socket);
            validateMonitorUrl(monitor);
            await checkReferences(store, monitor, userID, null);
            await resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, userID, monitor.ignoreTls);
            let model = store.createModel("monitor") as StoredModel<Monitor>;

            let notificationIDList = monitor.notificationIDList;
            delete monitor.notificationIDList;

            // An edit ignores "active" and "created_date".
            validateRequiredFields(monitor, [...REQUIRED_FIELDS, "active", "created_date"]);
            validateOnOffFields(monitor, [...ON_OFF_FIELDS, "active"]);
            if (monitor.accepted_statuscodes !== undefined) {
                monitor.accepted_statuscodes_json = JSON.stringify(monitor.accepted_statuscodes);
                delete monitor.accepted_statuscodes;
            }

            // A new monitor gets its own ID. Saving it with an ID would overwrite that monitor.
            delete monitor.id;

            monitor.kafkaProducerBrokers = JSON.stringify(monitor.kafkaProducerBrokers);
            monitor.kafkaProducerSaslOptions = JSON.stringify(monitor.kafkaProducerSaslOptions);

            monitor.conditions = JSON.stringify(monitor.conditions ?? []);

            monitor.rabbitmqNodes = JSON.stringify(monitor.rabbitmqNodes);

            /*
             * List of frontend-only properties that should not be saved to the database.
             * Should clean up before saving to the database.
             */
            const frontendOnlyProperties = [
                "humanReadableInterval",
                "globalpingdnsresolvetypeoptions",
                "resendInterval",
                "responsecheck",
            ];
            for (const prop of frontendOnlyProperties) {
                if (prop in monitor) {
                    delete monitor[prop];
                }
            }

            model.import(monitor);
            // Map camelCase frontend property to snake_case database column
            if (monitor.retryOnlyOnStatusCodeFailure !== undefined) {
                model.retry_only_on_status_code_failure = monitor.retryOnlyOnStatusCodeFailure;
            }
            model.user_id = userID;

            model.validate();

            await saveMonitor(store, model.id, monitor.parent, async (transaction) => {
                // Again, because something may be gone since the first check.
                await checkReferences(transaction, { ...monitor, notificationIDList }, userID, null);
                await clearUnusedIgnoreTls(transaction, model);
                await transaction.saveModel(model);
                await updateMonitorNotification(transaction, model.id, notificationIDList);
            });

            await server.sendUpdateMonitorIntoList({ userID }, model.id);

            if (monitor.active ?? true) {
                await monitors.start(userID, model.id);
            }

            log.info("monitor", `Added Monitor: ${model.id} User ID: ${userID}`);

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
                monitorID: model.id,
            });
        } catch (e) {
            log.error("monitor", `Error adding Monitor: ${monitor.id} User ID: ${userID}`);

            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    // Edit a monitor
    socket.on("editMonitor", async (monitor: MonitorPayload, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            const monitorID = Number(monitor?.id);
            if (!Number.isSafeInteger(monitorID) || monitorID <= 0) {
                throw new Error("Invalid monitor ID.");
            }

            // An edit can unlink them, so they are read before it.
            const descendantIDs = await Monitor.getAllChildrenIDs(monitorID, store);

            await monitors.change(userID, monitorID, async ({ restart }) => {
                let removeGroupChildren = false;
                let model = (await store.findOne("monitor", " id = ? ", [monitorID])) as StoredModel<Monitor> | null;

                if (model === null || model.user_id !== userID) {
                    throw new Error("You do not own this monitor.");
                }
                validateMonitorUrl(monitor);
                await checkReferences(store, monitor, userID, monitorID);
                await resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, userID, monitor.ignoreTls);

                // Remove children if monitor type has changed (from group to non-group)
                if (model.type === "group" && monitor.type !== model.type) {
                    removeGroupChildren = true;
                }

                validateRequiredFields(monitor, REQUIRED_FIELDS);
                validateOnOffFields(monitor, ON_OFF_FIELDS);

                model.name = monitor.name;
                model.description = monitor.description;
                model.parent = monitor.parent;
                model.type = monitor.type;
                model.subtype = monitor.subtype;
                model.url = monitor.url;
                model.wsIgnoreSecWebsocketAcceptHeader = monitor.wsIgnoreSecWebsocketAcceptHeader;
                model.wsSubprotocol = monitor.wsSubprotocol;
                model.method = monitor.method ?? model.method;
                model.body = monitor.body;
                model.ipFamily = monitor.ipFamily;
                model.headers = monitor.headers;
                model.basic_auth_user = monitor.basic_auth_user;
                model.basic_auth_pass = monitor.basic_auth_pass;
                model.bearer_token = monitor.bearer_token;
                model.timeout = monitor.timeout;
                model.oauth_client_id = monitor.oauth_client_id;
                model.oauth_client_secret = monitor.oauth_client_secret;
                model.oauth_auth_method = monitor.oauth_auth_method;
                model.oauth_token_url = monitor.oauth_token_url;
                model.oauth_scopes = monitor.oauth_scopes;
                model.oauth_audience = monitor.oauth_audience;
                model.tlsCa = monitor.tlsCa;
                model.tlsCert = monitor.tlsCert;
                model.tlsKey = monitor.tlsKey;
                model.interval = monitor.interval;
                model.retryInterval = monitor.retryInterval;
                model.hostname = monitor.hostname;
                model.game = monitor.game;
                model.maxretries = monitor.maxretries;
                model.port = monitor.port;
                model.location = monitor.location;
                model.protocol = monitor.protocol;

                model.keyword = monitor.keyword;
                model.invertKeyword = monitor.invertKeyword;
                model.ignoreTls = monitor.ignoreTls;
                model.expiryNotification = monitor.expiryNotification;
                model.domainExpiryNotification = monitor.domainExpiryNotification;
                model.upsideDown = monitor.upsideDown;
                model.packetSize = monitor.packetSize;
                model.maxredirects = monitor.maxredirects;
                if (monitor.accepted_statuscodes !== undefined) {
                    model.accepted_statuscodes_json = JSON.stringify(monitor.accepted_statuscodes);
                }
                model.save_response = monitor.saveResponse;
                model.save_error_response = monitor.saveErrorResponse;
                if (monitor.responseMaxLength !== undefined) {
                    model.response_max_length = monitor.responseMaxLength;
                }
                model.dns_resolve_type = monitor.dns_resolve_type;
                model.dns_resolve_server = monitor.dns_resolve_server;
                model.pushToken = monitor.pushToken;
                model.docker_container = monitor.docker_container;
                model.docker_host = monitor.docker_host;
                model.proxyId = Number.isInteger(monitor.proxyId) ? monitor.proxyId : null;
                model.mqttUsername = monitor.mqttUsername;
                model.mqttPassword = monitor.mqttPassword;
                model.mqttTopic = monitor.mqttTopic;
                model.mqttSuccessMessage = monitor.mqttSuccessMessage;
                model.mqttCheckType = monitor.mqttCheckType;
                model.mqttWebsocketPath = monitor.mqttWebsocketPath;
                model.databaseConnectionString = monitor.databaseConnectionString;
                model.databaseQuery = monitor.databaseQuery;
                model.authMethod = monitor.authMethod;
                model.authWorkstation = monitor.authWorkstation;
                model.authDomain = monitor.authDomain;
                model.grpcUrl = monitor.grpcUrl;
                model.grpcProtobuf = monitor.grpcProtobuf;
                model.grpcServiceName = monitor.grpcServiceName;
                model.grpcMethod = monitor.grpcMethod;
                model.grpcBody = monitor.grpcBody;
                model.grpcMetadata = monitor.grpcMetadata;
                model.grpcEnableTls = monitor.grpcEnableTls;
                model.radiusUsername = monitor.radiusUsername;
                model.radiusPassword = monitor.radiusPassword;
                model.radiusCalledStationId = monitor.radiusCalledStationId;
                model.radiusCallingStationId = monitor.radiusCallingStationId;
                model.radiusSecret = monitor.radiusSecret;
                model.httpBodyEncoding = monitor.httpBodyEncoding;
                model.expectedValue = monitor.expectedValue;
                model.jsonPath = monitor.jsonPath;
                model.kafkaProducerTopic = monitor.kafkaProducerTopic;
                model.kafkaProducerBrokers = JSON.stringify(monitor.kafkaProducerBrokers);
                model.kafkaProducerAllowAutoTopicCreation = monitor.kafkaProducerAllowAutoTopicCreation;
                model.kafkaProducerSaslOptions = JSON.stringify(monitor.kafkaProducerSaslOptions);
                model.kafkaProducerMessage = monitor.kafkaProducerMessage;
                model.cacheBust = monitor.cacheBust;
                model.kafkaProducerSsl = monitor.kafkaProducerSsl;
                model.kafkaProducerAllowAutoTopicCreation = monitor.kafkaProducerAllowAutoTopicCreation;
                model.gamedigGivenPortOnly = monitor.gamedigGivenPortOnly;
                model.gamedigToken = monitor.gamedigToken;
                model.remote_browser = monitor.remote_browser;
                model.smtpSecurity = monitor.smtpSecurity;
                model.snmpVersion = monitor.snmpVersion;
                model.snmpOid = monitor.snmpOid;
                model.snmpV3Username = monitor.snmpV3Username;
                model.jsonPathOperator = monitor.jsonPathOperator;
                model.retry_only_on_status_code_failure = Boolean(monitor.retryOnlyOnStatusCodeFailure);
                model.rabbitmqNodes = JSON.stringify(monitor.rabbitmqNodes);
                model.rabbitmqUsername = monitor.rabbitmqUsername;
                model.rabbitmqPassword = monitor.rabbitmqPassword;
                if (monitor.conditions !== undefined) {
                    model.conditions = JSON.stringify(monitor.conditions ?? []);
                }
                model.manual_status = monitor.manual_status;
                model.system_service_name = monitor.system_service_name;
                model.expected_tls_alert = monitor.expectedTlsAlert;
                model.screenshot_delay = monitor.screenshot_delay;

                // ping advanced options
                model.ping_numeric = monitor.ping_numeric;
                model.ping_count = monitor.ping_count;
                model.ping_per_request_timeout = monitor.ping_per_request_timeout;

                model.validate();

                await saveMonitor(store, model.id, monitor.parent, async (transaction) => {
                    // Again, because something may be gone since the first check.
                    await checkReferences(transaction, monitor, userID, monitorID);
                    await clearUnusedIgnoreTls(transaction, model);
                    await transaction.saveModel(model);
                    if (removeGroupChildren) {
                        await Monitor.unlinkAllChildren(transaction, monitorID);
                    }
                    if (monitor.notificationIDList !== undefined) {
                        await updateMonitorNotification(transaction, model.id, monitor.notificationIDList);
                    }
                });

                if (model.active) {
                    await restart();
                }

                await server.sendUpdateMonitorIntoList({ userID }, model.id);
            });
            await refreshMonitors(userID, descendantIDs);

            callback({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                monitorID,
            });
        } catch (e) {
            log.error("monitor", e);
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("getMonitorList", async (callback: MonitorAck) => {
        try {
            checkLogin(socket);
            await server.sendMonitorList(socket);
            callback({
                ok: true,
            });
        } catch (e) {
            log.error("monitor", e);
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("getMonitor", async (monitorID: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            log.info("monitor", `Get Monitor: ${monitorID} User ID: ${socket.userID}`);

            let monitor = (await store.findOne("monitor", " id = ? AND user_id = ? ", [
                monitorID,
                socket.userID,
            ])) as StoredModel<Monitor> | null;
            // The same answer for a monitor of another account, which the account must not learn about.
            if (!monitor) {
                callback({ ok: false, msg: "monitorNotFound", msgi18n: true });
                return;
            }
            const monitorData = [{ id: monitor.id, active: monitor.active, name: monitor.name }];
            const preloadData = await Monitor.preparePreloadData(store, monitorData, server);
            callback({
                ok: true,
                monitor: monitor.toJSON(preloadData),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("getMonitorScreenshot", async (monitorID: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const monitor = await store.findOne("monitor", " id = ? AND user_id = ? AND type = 'real-browser' ", [
                monitorID,
                socket.userID,
            ]);
            if (!monitor) {
                callback({ ok: false });
                return;
            }
            const filename = jwt.sign(monitor.id, server.jwtSecret) + ".png";
            const screenshot = await Bun.file(join(screenshotDir, filename)).arrayBuffer();
            callback({ ok: true, image: "data:image/png;base64," + Buffer.from(screenshot).toString("base64") });
        } catch {
            callback({ ok: false });
        }
    });

    // partial { type, url, hostname, grpcUrl }
    socket.on(
        "checkDomain",
        async (partial: { type: string; url?: string; hostname?: string; grpcUrl?: string }, callback: MonitorAck) => {
            try {
                checkLogin(socket);
                const { default: DomainExpiry } = await import("@/server/model/domain_expiry");
                const supportInfo = await DomainExpiry.checkSupport(partial, settings);
                callback({
                    ok: true,
                    domain: supportInfo.domain,
                    tld: supportInfo.tld,
                });
            } catch (e) {
                callback({
                    ok: false,
                    msg: (e as MonitorError).message,
                    msgi18n: !!(e as MonitorError).msgi18n,
                    meta: (e as MonitorError).meta ?? {},
                });
            }
        }
    );

    socket.on("getMonitorBeats", async (monitorID: number, period: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            log.info("monitor", `Get Monitor Beats: ${monitorID} User ID: ${socket.userID}`);

            if (period == null) {
                throw new Error("Invalid period.");
            }

            const list = await heartbeatData.recentForOwner(socket.userID, monitorID, period);

            callback({
                ok: true,
                data: list,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    // Start or Resume the monitor
    socket.on("resumeMonitor", async (monitorID: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            await monitors.start(userID, monitorID);
            await server.sendUpdateMonitorIntoList({ userID }, monitorID);
            await refreshMonitors(userID, await Monitor.getAllChildrenIDs(monitorID, store));

            callback({
                ok: true,
                msg: "successResumed",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("pauseMonitor", async (monitorID: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            await monitors.pause(userID, monitorID);
            await server.sendUpdateMonitorIntoList({ userID }, monitorID);
            await refreshMonitors(userID, await Monitor.getAllChildrenIDs(monitorID, store));

            callback({
                ok: true,
                msg: "successPaused",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on(
        "deleteMonitor",
        async (monitorID: number, deleteChildren: boolean | MonitorAck, callback: MonitorAck) => {
            try {
                // Backward compatibility: if deleteChildren is omitted, the second parameter is the callback
                if (typeof deleteChildren === "function") {
                    callback = deleteChildren;
                    deleteChildren = false;
                }

                checkLogin(socket);
                const { userID } = socket;

                const startTime = Date.now();

                // Check if this is a group monitor
                const monitor = await store.findOne("monitor", " id = ? AND user_id = ? ", [monitorID, userID]);
                if (!monitor) {
                    // The client that asked may still show it.
                    await server.sendDeleteMonitorFromList({ userID }, monitorID);
                    throw new Error("You do not own this monitor.");
                }

                // Log with context about deletion type
                if (monitor.type === "group") {
                    if (deleteChildren) {
                        log.info("manage", `Delete Group and Children: ${monitorID} User ID: ${userID}`);
                    } else {
                        log.info("manage", `Delete Group (unlink children): ${monitorID} User ID: ${userID}`);
                    }
                } else {
                    log.info("manage", `Delete Monitor: ${monitorID} User ID: ${userID}`);
                }

                // An edit that was sent before may still change the type, so only its turn can tell.
                const children = await monitors.change(userID, monitorID, async ({ remove }) => {
                    const current = await store.findOne("monitor", " id = ? AND user_id = ? ", [monitorID, userID]);
                    if (current?.type === "group" && deleteChildren) {
                        return (await Monitor.getChildren(monitorID, store)) as Array<{ id: number }>;
                    }
                    if (current?.type === "group") {
                        const descendantIDs = await Monitor.getAllChildrenIDs(monitorID, store);
                        await Monitor.unlinkAllChildren(store, monitorID);
                        await refreshMonitors(userID, descendantIDs);
                    }
                    await remove();
                    return null;
                });
                if (children !== null) {
                    for (const { id } of children) {
                        if (await monitors.removeFromGroup(userID, monitorID, id)) {
                            await server.sendDeleteMonitorFromList({ userID }, id);
                        }
                    }
                    await monitors.remove(userID, monitorID);
                }

                const endTime = Date.now();

                // Log completion with context about children handling
                if (monitor.type === "group") {
                    if (deleteChildren) {
                        log.info(
                            "DB",
                            `Delete Monitor completed (group and children deleted) in: ${endTime - startTime} ms`
                        );
                    } else {
                        log.info(
                            "DB",
                            `Delete Monitor completed (group deleted, children unlinked) in: ${endTime - startTime} ms`
                        );
                    }
                } else {
                    log.info("DB", `Delete Monitor completed in: ${endTime - startTime} ms`);
                }

                callback({
                    ok: true,
                    msg: "successDeleted",
                    msgi18n: true,
                });
                await server.sendDeleteMonitorFromList({ userID }, monitorID);
            } catch (e) {
                callback({
                    ok: false,
                    msg: (e as MonitorError).message,
                });
            }
        }
    );

    socket.on("getTags", async (callback: MonitorAck) => {
        try {
            checkLogin(socket);

            const list = await store.findAll("tag");

            callback({
                ok: true,
                tags: list.map((model: { toJSON(): unknown }) => model.toJSON()),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("addTag", async (tag: { id?: number; name: string; color: string }, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            let model = store.createModel("tag");
            model.name = tag.name;
            model.color = tag.color;
            await store.saveModel(model);

            callback({
                ok: true,
                tag: await model.toJSON(),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("editTag", async (tag: { id?: number; name: string; color: string }, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            let model = await store.findOne("tag", " id = ? ", [tag.id]);
            if (model == null) {
                callback({
                    ok: false,
                    msg: "tagNotFound",
                    msgi18n: true,
                });
                return;
            }
            model.name = tag.name;
            model.color = tag.color;
            await store.saveModel(model);

            callback({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                tag: await model.toJSON(),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("deleteTag", async (tagID: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            const deleted = await store.getAll("DELETE FROM tag WHERE id = ? RETURNING id", [tagID]);
            if (deleted.length === 0) {
                callback({
                    ok: false,
                    msg: "tagNotFound",
                    msgi18n: true,
                });
                return;
            }

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("addMonitorTag", async (tagID: number, monitorID: number, value: string, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            await checkMonitorOwner(store, monitorID, userID);

            await store.exec("INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (?, ?, ?)", [
                tagID,
                monitorID,
                value,
            ]);

            await server.sendUpdateMonitorIntoList({ userID }, monitorID);

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("editMonitorTag", async (tagID: number, monitorID: number, value: string, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            await checkMonitorOwner(store, monitorID, userID);

            const changed = await store.getAll(
                "UPDATE monitor_tag SET value = ? WHERE tag_id = ? AND monitor_id = ? RETURNING id",
                [value, tagID, monitorID]
            );

            // Also after a refusal, because the client that asked still shows the tag.
            await server.sendUpdateMonitorIntoList({ userID }, monitorID);
            if (changed.length === 0) {
                throw new Error("The monitor does not have this tag.");
            }

            callback({
                ok: true,
                msg: "successEdited",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("deleteMonitorTag", async (tagID: number, monitorID: number, value: string, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            await checkMonitorOwner(store, monitorID, userID);

            const deleted = await store.getAll(
                "DELETE FROM monitor_tag WHERE tag_id = ? AND monitor_id = ? AND value IS ? RETURNING id",
                [tagID, monitorID, value]
            );

            // Also after a refusal, because the client that asked still shows the tag.
            await server.sendUpdateMonitorIntoList({ userID }, monitorID);
            if (deleted.length === 0) {
                throw new Error("The monitor does not have this tag.");
            }

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("monitorImportantHeartbeatListCount", async (monitorID: number, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            const count = await heartbeatData.importantCount(socket.userID, monitorID);

            callback({
                ok: true,
                count: count,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on(
        "monitorImportantHeartbeatListPaged",
        async (monitorID: number, offset: number, count: number, callback: MonitorAck) => {
            try {
                checkLogin(socket);

                const list = await heartbeatData.importantPage(socket.userID, monitorID, offset, count);

                callback({
                    ok: true,
                    data: list,
                });
            } catch (e) {
                callback({
                    ok: false,
                    msg: (e as MonitorError).message,
                });
            }
        }
    );
}
