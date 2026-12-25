import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { belongsToOtherAccount } from "@/server/account-ownership";
import type { OwnedTable } from "@/server/account-ownership";
import { isHttpUrl } from "@/server/http-client";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import jwt from "@/server/jwt";
import { log } from "@/server/logger";
import Monitor from "@/server/model/monitor";
import { readMonitorID } from "@/server/monitor-id";
import { checkDescendantIDs, saveMonitor } from "@/server/monitor-tree";
import { TagRepository } from "@/server/repositories/tags";
import type { MonitorTagNotFound, TagInput } from "@/server/repositories/tags";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { resolveCoreHttpProxy } from "@/server/proxy-validation";
import { checkLogin } from "@/server/socket-auth";
import { legacyRequest, onRequest } from "@/server/socket-session";
import { applyEdit, describeEdited, findChange } from "@/server/monitor-edit";
import { decodeMonitorEdit, decodeNewMonitor, SentMonitor } from "@/server/monitor-fields";
import type { MonitorEdit, MonitorFields, NewMonitor } from "@/server/monitor-fields";
import { checkJsonSettings } from "@/server/monitor-json-settings";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { logModule } from "@/server/services/logging";
import type { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { SqliteError } from "@/server/services/sqlite";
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

/** What a monitor uses. `newProxyId` is a proxy that it did not use before. */
interface References {
    docker_host?: unknown;
    remote_browser?: unknown;
    parent?: unknown;
    newProxyId?: unknown;
    notificationIDList?: SelectedNotifications;
}

type SelectedNotifications = MonitorFields["notificationIDList"];

/** The store or a transaction. */
type Reader = Pick<SQLiteStore, "getCell">;

const HTTP_URL_MONITOR_TYPES = new Set(["http", "keyword", "json-query"]);

function hasHttpUrl(value: unknown): boolean {
    const url = typeof value === "string" ? URL.parse(value) : null;
    return url !== null && isHttpUrl(url);
}

function validateMonitorUrl(monitor: { type: string; url?: unknown; rabbitmqNodes?: unknown }): void {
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
async function checkReferences(store: Reader, monitor: References, userID: number, monitorID: number | null) {
    const { docker_host: dockerHost, parent, remote_browser: remoteBrowser, newProxyId } = monitor;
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
    if (
        newProxyId !== null &&
        newProxyId !== undefined &&
        !(Number.isInteger(newProxyId) && (await canUse(store, "proxy", newProxyId, userID)))
    ) {
        throw new Error("Assigned proxy is unavailable for this monitor");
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

function getSelectedNotificationIDs(notificationIDList: SelectedNotifications) {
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
    notificationIDList: SelectedNotifications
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
    runtime: RepositoryRuntime,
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

    async function addMonitor(userID: number, monitor: NewMonitor) {
        const references = { ...monitor, newProxyId: monitor.proxyId };
        validateMonitorUrl(monitor);
        await checkReferences(store, references, userID, null);
        await resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, userID, monitor.ignoreTls);

        const model = store.createModel("monitor") as StoredModel<Monitor>;
        applyEdit(model, { conditions: [], ...monitor });
        if (monitor.active !== undefined) {
            model.active = monitor.active;
        }
        model.user_id = userID;
        checkJsonSettings(model.export(), monitor, null);
        model.validate();

        await saveMonitor(store, model.id, monitor.parent, async (transaction) => {
            // Again, because something may be gone since the first check.
            await checkReferences(transaction, references, userID, null);
            await clearUnusedIgnoreTls(transaction, model);
            await transaction.saveModel(model);
            await updateMonitorNotification(transaction, model.id, monitor.notificationIDList);
        });
        await server.sendUpdateMonitorIntoList({ userID }, model.id);
        if (monitor.active ?? true) {
            await monitors.start(userID, model.id);
        }
        return Number(model.id);
    }

    async function editMonitor(userID: number, monitorID: number, monitor: MonitorEdit) {
        // An edit can unlink them, so they are read before it.
        const descendantIDs = await Monitor.getAllChildrenIDs(monitorID, store);

        await monitors.change(userID, monitorID, async ({ restart }) => {
            const model = (await store.findOne("monitor", " id = ? ", [monitorID])) as StoredModel<Monitor> | null;
            if (model === null || model.user_id !== userID) {
                throw new Error("You do not own this monitor.");
            }

            const previous = model.export();
            const columns = applyEdit(model, monitor);
            const { parent, notificationIDList } = monitor;
            const edited = { ...describeEdited(model, monitor, previous), parent, notificationIDList };
            validateMonitorUrl(edited);
            await checkReferences(store, edited, userID, monitorID);
            await resolveCoreHttpProxy(store, edited.type, edited.proxyId, userID, edited.ignoreTls);
            checkJsonSettings(model.export(), monitor, previous);
            model.validate();

            await saveMonitor(store, model.id, parent, async (transaction) => {
                // Again, because something may be gone since the first check.
                await checkReferences(transaction, edited, userID, monitorID);
                await clearUnusedIgnoreTls(transaction, model);
                const change = transaction.createModel("monitor");
                change.import({ id: monitorID, ...findChange(model.export(), previous, columns) });
                await transaction.saveModel(change);
                // Only a group has monitors below it.
                if (previous.type === "group" && edited.type !== "group") {
                    await Monitor.unlinkAllChildren(transaction, monitorID);
                }
                if (notificationIDList !== undefined) {
                    await updateMonitorNotification(transaction, model.id, notificationIDList);
                }
            });

            if (model.active) {
                await restart();
            }
            await server.sendUpdateMonitorIntoList({ userID }, model.id);
        });
        await refreshMonitors(userID, descendantIDs);
    }

    onRequest(
        runtime,
        socket,
        { event: "add", args: Schema.Tuple([SentMonitor]), invalid: "The form must be an object" },
        Effect.fnUntraced(
            function* (userID, [sent]) {
                const monitor = yield* decodeNewMonitor(sent);
                const monitorID = yield* legacyRequest(() => addMonitor(userID, monitor));
                yield* Effect.logInfo(`Added Monitor: ${monitorID} User ID: ${userID}`);
                return { msg: "successAdded", msgi18n: true, monitorID };
            },
            (added, userID) =>
                Effect.tapError(added, () => Effect.logError(`Error adding Monitor. User ID: ${userID}`)),
            Effect.annotateLogs(logModule("monitor"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "editMonitor", args: Schema.Tuple([SentMonitor]), invalid: "Invalid monitor ID." },
        Effect.fnUntraced(
            function* (userID, [sent]) {
                const monitorID = yield* legacyRequest(() => readMonitorID(sent.id));
                const edit = yield* decodeMonitorEdit(sent);
                yield* legacyRequest(() => editMonitor(userID, monitorID, edit));
                return { msg: "Saved.", msgi18n: true, monitorID };
            },
            // A refused field has no cause. Its name comes from the client and does not belong in the log.
            Effect.tapError(({ cause }) => (cause === undefined ? Effect.void : Effect.logError(cause))),
            Effect.annotateLogs(logModule("monitor"))
        )
    );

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
                const { default: DomainExpiry } = await import("@/server/domain-expiry");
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
    socket.on("resumeMonitor", async (sentID: unknown, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            const monitorID = readMonitorID(sentID);
            await monitors.start(userID, monitorID, () => server.sendUpdateMonitorIntoList({ userID }, monitorID));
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

    socket.on("pauseMonitor", async (sentID: unknown, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            const monitorID = readMonitorID(sentID);
            await monitors.pause(userID, monitorID, () => server.sendUpdateMonitorIntoList({ userID }, monitorID));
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

    socket.on("deleteMonitor", async (sentID: unknown, deleteChildren: boolean | MonitorAck, callback: MonitorAck) => {
        try {
            // Backward compatibility: if deleteChildren is omitted, the second parameter is the callback
            if (typeof deleteChildren === "function") {
                callback = deleteChildren;
                deleteChildren = false;
            }

            checkLogin(socket);
            const { userID } = socket;
            const monitorID = readMonitorID(sentID);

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
                    await checkDescendantIDs(store, monitorID);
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
                    for (const removedID of await monitors.removeFromGroup(userID, monitorID, id)) {
                        await server.sendDeletedMonitor(userID, removedID);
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
            await server.sendDeletedMonitor(userID, monitorID);
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("getTags", async (callback: MonitorAck) => {
        try {
            checkLogin(socket);

            const tags = await runtime.runPromise(TagRepository.use(({ list }) => list));

            callback({
                ok: true,
                tags,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("addTag", async (input: TagInput, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            const tag = await runtime.runPromise(TagRepository.use((tags) => tags.add(input)));

            callback({
                ok: true,
                tag,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as MonitorError).message,
            });
        }
    });

    socket.on("editTag", async (input: TagInput & { id?: number }, callback: MonitorAck) => {
        try {
            checkLogin(socket);

            const tag = await runtime.runPromise(
                TagRepository.use((tags) => tags.change(input.id, input)).pipe(
                    Effect.catchTag("TagNotFound", () => Effect.succeed(null))
                )
            );
            if (tag === null) {
                callback({
                    ok: false,
                    msg: "tagNotFound",
                    msgi18n: true,
                });
                return;
            }

            callback({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                tag,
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

            const deleted = await runtime.runPromise(
                TagRepository.use((tags) => tags.delete(tagID)).pipe(
                    Effect.as(true),
                    Effect.catchTag("TagNotFound", () => Effect.succeed(false))
                )
            );
            if (!deleted) {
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

            await runtime.runPromise(TagRepository.use((tags) => tags.addToMonitor({ tagID, monitorID, value })));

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

    /** Changes a tag of a monitor and sends the monitor, also after a refusal: the client still shows the tag. */
    async function changeTagUse(
        userID: number | null,
        monitorID: number,
        change: (tags: TagRepository["Service"]) => Effect.Effect<void, MonitorTagNotFound | SqliteError>
    ) {
        const send = Effect.promise(() => server.sendUpdateMonitorIntoList({ userID }, monitorID));
        await runtime.runPromise(
            TagRepository.use(change).pipe(
                Effect.tapErrorTag("MonitorTagNotFound", () => send),
                Effect.andThen(send)
            )
        );
    }

    socket.on("editMonitorTag", async (tagID: number, monitorID: number, value: string, callback: MonitorAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            await checkMonitorOwner(store, monitorID, userID);

            await changeTagUse(userID, monitorID, (tags) => tags.changeOnMonitor({ tagID, monitorID, value }));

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

            await changeTagUse(userID, monitorID, (tags) => tags.deleteFromMonitor({ tagID, monitorID, value }));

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
