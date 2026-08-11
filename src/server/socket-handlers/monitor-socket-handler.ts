import { join } from "node:path";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import jwt from "@/server/jwt";
import { log } from "@/server/logger";
import Monitor from "@/server/model/monitor";
import { resolveCoreHttpProxy } from "@/server/proxy-validation";
import { checkLogin } from "@/server/socket-auth";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { Settings } from "@/server/settings";
import type { BunSQLiteRedbean } from "@/server/sqlite-core";

type MonitorSocket = {
    userID: number | null;
    on(event: string, listener: (...args: never[]) => Promise<void>): void;
};

type MonitorError = Error & { msgi18n?: boolean; meta?: unknown };

type MonitorAck = (result: Record<string, unknown>) => void;

type MonitorPayload = Record<string, unknown> & {
    type: string;
    parent: number | null;
    accepted_statuscodes?: string[];
    notificationIDList?: Record<string, unknown>;
};

type MonitorAction = (userID: number | null, monitorID: number) => Promise<void>;

/**
 * Update notifications for a given monitor
 * @param {number} monitorID ID of monitor to update
 * @param {number[]} notificationIDList List of new notification
 * providers to add
 * @returns {Promise<void>}
 */
async function updateMonitorNotification(
    store: BunSQLiteRedbean,
    monitorID: number,
    notificationIDList: Record<string, unknown> | undefined
) {
    const selectedNotificationIDs = new Set(
        Object.entries(notificationIDList || {})
            .filter(([, selected]) => selected)
            .map(([notificationID]) => Number(notificationID))
            .filter((notificationID) => Number.isSafeInteger(notificationID) && notificationID > 0)
    );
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
        const relation = store.dispense("monitor_notification");
        relation.monitor_id = monitorID;
        relation.notification_id = notificationID;
        await store.store(relation);
    }
}

export function monitorSocketHandler(
    socket: MonitorSocket,
    store: BunSQLiteRedbean,
    server: IgloMonitorServer,
    settings: Settings,
    heartbeatData: HeartbeatDataPlane,
    screenshotDir: string,
    runMonitorLifecycleOperation: (monitorID: number, operation: () => Promise<void>) => Promise<void>,
    startMonitor: MonitorAction,
    startMonitorInternal: MonitorAction,
    pauseMonitor: MonitorAction
): void {
    // Add a new monitor
    socket.on("add", async (monitor: MonitorPayload, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            await resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, socket.userID, monitor.ignoreTls);
            let bean = store.dispense("monitor");

            let notificationIDList = monitor.notificationIDList;
            delete monitor.notificationIDList;

            // Ensure status code ranges are strings
            if (!monitor.accepted_statuscodes!.every((code) => typeof code === "string")) {
                throw new Error("Accepted status codes are not all strings");
            }
            monitor.accepted_statuscodes_json = JSON.stringify(monitor.accepted_statuscodes);
            delete monitor.accepted_statuscodes;

            monitor.kafkaProducerBrokers = JSON.stringify(monitor.kafkaProducerBrokers);
            monitor.kafkaProducerSaslOptions = JSON.stringify(monitor.kafkaProducerSaslOptions);

            monitor.conditions = JSON.stringify(monitor.conditions);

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

            bean.import(monitor);
            // Map camelCase frontend property to snake_case database column
            if (monitor.retryOnlyOnStatusCodeFailure !== undefined) {
                bean.retry_only_on_status_code_failure = monitor.retryOnlyOnStatusCodeFailure;
            }
            bean.user_id = socket.userID;

            bean.validate();

            await store.store(bean);

            await updateMonitorNotification(store, bean.id, notificationIDList);

            await server.sendUpdateMonitorIntoList(socket, bean.id);

            if (monitor.active !== false) {
                await startMonitor(socket.userID, bean.id);
            }

            log.info("monitor", `Added Monitor: ${bean.id} User ID: ${socket.userID}`);

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
                monitorID: bean.id,
            });
        } catch (e) {
            log.error("monitor", `Error adding Monitor: ${monitor.id} User ID: ${socket.userID}`);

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
            const monitorID = Number(monitor?.id);
            if (!Number.isSafeInteger(monitorID) || monitorID <= 0) {
                throw new Error("Invalid monitor ID.");
            }

            await runMonitorLifecycleOperation(monitorID, async () => {
                let removeGroupChildren = false;
                let bean = await store.findOne("monitor", " id = ? ", [monitorID]);

                if (bean.user_id !== socket.userID) {
                    throw new Error("Permission denied.");
                }
                await resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, socket.userID, monitor.ignoreTls);

                // Check if Parent is Descendant (would cause endless loop)
                if (monitor.parent !== null) {
                    const childIDs = await Monitor.getAllChildrenIDs(monitorID, store);
                    if (childIDs.includes(monitor.parent)) {
                        throw new Error("Invalid Monitor Group");
                    }
                }

                // Remove children if monitor type has changed (from group to non-group)
                if (bean.type === "group" && monitor.type !== bean.type) {
                    removeGroupChildren = true;
                }

                // Ensure status code ranges are strings
                if (!monitor.accepted_statuscodes!.every((code) => typeof code === "string")) {
                    throw new Error("Accepted status codes are not all strings");
                }

                bean.name = monitor.name;
                bean.description = monitor.description;
                bean.parent = monitor.parent;
                bean.type = monitor.type;
                bean.subtype = monitor.subtype;
                bean.url = monitor.url;
                bean.wsIgnoreSecWebsocketAcceptHeader = monitor.wsIgnoreSecWebsocketAcceptHeader;
                bean.wsSubprotocol = monitor.wsSubprotocol;
                bean.method = monitor.method;
                bean.body = monitor.body;
                bean.ipFamily = monitor.ipFamily;
                bean.headers = monitor.headers;
                bean.basic_auth_user = monitor.basic_auth_user;
                bean.basic_auth_pass = monitor.basic_auth_pass;
                bean.bearer_token = monitor.bearer_token;
                bean.timeout = monitor.timeout;
                bean.oauth_client_id = monitor.oauth_client_id;
                bean.oauth_client_secret = monitor.oauth_client_secret;
                bean.oauth_auth_method = monitor.oauth_auth_method;
                bean.oauth_token_url = monitor.oauth_token_url;
                bean.oauth_scopes = monitor.oauth_scopes;
                bean.oauth_audience = monitor.oauth_audience;
                bean.tlsCa = monitor.tlsCa;
                bean.tlsCert = monitor.tlsCert;
                bean.tlsKey = monitor.tlsKey;
                bean.interval = monitor.interval;
                bean.retryInterval = monitor.retryInterval;
                bean.hostname = monitor.hostname;
                bean.game = monitor.game;
                bean.maxretries = monitor.maxretries;
                bean.port = monitor.port;
                bean.location = monitor.location;
                bean.protocol = monitor.protocol;

                bean.keyword = monitor.keyword;
                bean.invertKeyword = monitor.invertKeyword;
                bean.ignoreTls = monitor.ignoreTls;
                bean.expiryNotification = monitor.expiryNotification;
                bean.domainExpiryNotification = monitor.domainExpiryNotification;
                bean.upsideDown = monitor.upsideDown;
                bean.packetSize = monitor.packetSize;
                bean.maxredirects = monitor.maxredirects;
                bean.accepted_statuscodes_json = JSON.stringify(monitor.accepted_statuscodes);
                bean.save_response = monitor.saveResponse;
                bean.save_error_response = monitor.saveErrorResponse;
                bean.response_max_length = monitor.responseMaxLength;
                bean.dns_resolve_type = monitor.dns_resolve_type;
                bean.dns_resolve_server = monitor.dns_resolve_server;
                bean.pushToken = monitor.pushToken;
                bean.docker_container = monitor.docker_container;
                bean.docker_host = monitor.docker_host;
                bean.proxyId = Number.isInteger(monitor.proxyId) ? monitor.proxyId : null;
                bean.mqttUsername = monitor.mqttUsername;
                bean.mqttPassword = monitor.mqttPassword;
                bean.mqttTopic = monitor.mqttTopic;
                bean.mqttSuccessMessage = monitor.mqttSuccessMessage;
                bean.mqttCheckType = monitor.mqttCheckType;
                bean.mqttWebsocketPath = monitor.mqttWebsocketPath;
                bean.databaseConnectionString = monitor.databaseConnectionString;
                bean.databaseQuery = monitor.databaseQuery;
                bean.authMethod = monitor.authMethod;
                bean.authWorkstation = monitor.authWorkstation;
                bean.authDomain = monitor.authDomain;
                bean.grpcUrl = monitor.grpcUrl;
                bean.grpcProtobuf = monitor.grpcProtobuf;
                bean.grpcServiceName = monitor.grpcServiceName;
                bean.grpcMethod = monitor.grpcMethod;
                bean.grpcBody = monitor.grpcBody;
                bean.grpcMetadata = monitor.grpcMetadata;
                bean.grpcEnableTls = monitor.grpcEnableTls;
                bean.radiusUsername = monitor.radiusUsername;
                bean.radiusPassword = monitor.radiusPassword;
                bean.radiusCalledStationId = monitor.radiusCalledStationId;
                bean.radiusCallingStationId = monitor.radiusCallingStationId;
                bean.radiusSecret = monitor.radiusSecret;
                bean.httpBodyEncoding = monitor.httpBodyEncoding;
                bean.expectedValue = monitor.expectedValue;
                bean.jsonPath = monitor.jsonPath;
                bean.kafkaProducerTopic = monitor.kafkaProducerTopic;
                bean.kafkaProducerBrokers = JSON.stringify(monitor.kafkaProducerBrokers);
                bean.kafkaProducerAllowAutoTopicCreation = monitor.kafkaProducerAllowAutoTopicCreation;
                bean.kafkaProducerSaslOptions = JSON.stringify(monitor.kafkaProducerSaslOptions);
                bean.kafkaProducerMessage = monitor.kafkaProducerMessage;
                bean.cacheBust = monitor.cacheBust;
                bean.kafkaProducerSsl = monitor.kafkaProducerSsl;
                bean.kafkaProducerAllowAutoTopicCreation = monitor.kafkaProducerAllowAutoTopicCreation;
                bean.gamedigGivenPortOnly = monitor.gamedigGivenPortOnly;
                bean.gamedigToken = monitor.gamedigToken;
                bean.remote_browser = monitor.remote_browser;
                bean.smtpSecurity = monitor.smtpSecurity;
                bean.snmpVersion = monitor.snmpVersion;
                bean.snmpOid = monitor.snmpOid;
                bean.jsonPathOperator = monitor.jsonPathOperator;
                bean.retry_only_on_status_code_failure = Boolean(monitor.retryOnlyOnStatusCodeFailure);
                bean.rabbitmqNodes = JSON.stringify(monitor.rabbitmqNodes);
                bean.rabbitmqUsername = monitor.rabbitmqUsername;
                bean.rabbitmqPassword = monitor.rabbitmqPassword;
                bean.conditions = JSON.stringify(monitor.conditions);
                bean.manual_status = monitor.manual_status;
                bean.system_service_name = monitor.system_service_name;
                bean.expected_tls_alert = monitor.expectedTlsAlert;
                bean.screenshot_delay = monitor.screenshot_delay;
                bean.screenshotDelay = monitor.screenshot_delay;

                // ping advanced options
                bean.ping_numeric = monitor.ping_numeric;
                bean.ping_count = monitor.ping_count;
                bean.ping_per_request_timeout = monitor.ping_per_request_timeout;

                bean.validate();

                await store.store(bean);

                if (removeGroupChildren) {
                    await Monitor.unlinkAllChildren(store, monitorID);
                }

                await updateMonitorNotification(store, bean.id, monitor.notificationIDList);

                if (await Monitor.isActive(bean.id, bean.active, store)) {
                    await startMonitorInternal(socket.userID, bean.id);
                }

                await server.sendUpdateMonitorIntoList(socket, bean.id);

                callback({
                    ok: true,
                    msg: "Saved.",
                    msgi18n: true,
                    monitorID: bean.id,
                });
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

            let monitor = await store.findOne("monitor", " id = ? AND user_id = ? ", [monitorID, socket.userID]);
            const monitorData = [{ id: monitor.id, active: monitor.active }];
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
            await startMonitor(socket.userID, monitorID);
            await server.sendUpdateMonitorIntoList(socket, monitorID);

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
            await pauseMonitor(socket.userID, monitorID);
            await server.sendUpdateMonitorIntoList(socket, monitorID);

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

                const startTime = Date.now();

                // Check if this is a group monitor
                const monitor = await store.findOne("monitor", " id = ? AND user_id = ? ", [monitorID, socket.userID]);

                // Log with context about deletion type
                if (monitor && monitor.type === "group") {
                    if (deleteChildren) {
                        log.info("manage", `Delete Group and Children: ${monitorID} User ID: ${socket.userID}`);
                    } else {
                        log.info("manage", `Delete Group (unlink children): ${monitorID} User ID: ${socket.userID}`);
                    }
                } else {
                    log.info("manage", `Delete Monitor: ${monitorID} User ID: ${socket.userID}`);
                }

                if (monitor && monitor.type === "group") {
                    // Get all children before processing
                    const children = await Monitor.getChildren(monitorID, store);

                    if (deleteChildren) {
                        // Delete all child monitors recursively
                        if (children && children.length > 0) {
                            for (const child of children) {
                                await Monitor.deleteMonitorRecursively(store, server, child.id, socket.userID);
                                await server.sendDeleteMonitorFromList(socket, child.id);
                            }
                        }
                    } else {
                        // Unlink all children from the group (set parent to null)
                        await Monitor.unlinkAllChildren(store, monitorID);

                        // Notify frontend to update each child monitor's parent to null
                        if (children && children.length > 0) {
                            for (const child of children) {
                                await server.sendUpdateMonitorIntoList(socket, child.id);
                            }
                        }
                    }
                }

                // Delete the monitor itself
                await Monitor.deleteMonitor(store, server, monitorID, socket.userID);

                const endTime = Date.now();

                // Log completion with context about children handling
                if (monitor && monitor.type === "group") {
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
                await server.sendDeleteMonitorFromList(socket, monitorID);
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
                tags: list.map((bean: { toJSON(): unknown }) => bean.toJSON()),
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

            let bean = store.dispense("tag");
            bean.name = tag.name;
            bean.color = tag.color;
            await store.store(bean);

            callback({
                ok: true,
                tag: await bean.toJSON(),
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

            let bean = await store.findOne("tag", " id = ? ", [tag.id]);
            if (bean == null) {
                callback({
                    ok: false,
                    msg: "tagNotFound",
                    msgi18n: true,
                });
                return;
            }
            bean.name = tag.name;
            bean.color = tag.color;
            await store.store(bean);

            callback({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                tag: await bean.toJSON(),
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

            await store.exec("DELETE FROM tag WHERE id = ? ", [tagID]);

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

            await store.exec("INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (?, ?, ?)", [
                tagID,
                monitorID,
                value,
            ]);

            await server.sendUpdateMonitorIntoList(socket, monitorID);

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

            await store.exec("UPDATE monitor_tag SET value = ? WHERE tag_id = ? AND monitor_id = ?", [
                value,
                tagID,
                monitorID,
            ]);

            await server.sendUpdateMonitorIntoList(socket, monitorID);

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

            await store.exec("DELETE FROM monitor_tag WHERE tag_id = ? AND monitor_id = ? AND value = ?", [
                tagID,
                monitorID,
                value,
            ]);

            await server.sendUpdateMonitorIntoList(socket, monitorID);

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
