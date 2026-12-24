// @ts-nocheck
"use strict";

import Monitor, { PUSH_RESEND_TOLERANCE_MS } from "@/server/model/monitor";
import dayjs from "dayjs";
import { UP, MAINTENANCE, DOWN, PENDING } from "@/constants";
import { flipStatus } from "@/util/status";
import { log } from "@/server/logger";
import { decodePathParam, jsonResponse } from "@/server/bun-response";

async function pushResponse(url, pushToken, server, store, heartbeatData, settings, disableFrameSameOrigin) {
    try {
        const msg = url.searchParams.get("msg") || "OK";
        const pingParam = url.searchParams.get("ping");
        let ping = pingParam === null || pingParam === "" ? null : Number.parseFloat(pingParam);
        let statusString = url.searchParams.get("status") || "up";
        const statusFromParam = statusString === "up" ? UP : DOWN;

        // Validate ping value - max 100 billion ms (~3.17 years).
        // Fits safely in both BIGINT and FLOAT(20,2).
        const MAX_PING_MS = 100000000000;
        if (ping !== null && (!Number.isFinite(ping) || ping < 0 || ping > MAX_PING_MS)) {
            throw new Error(`Invalid ping value. Must be between 0 and ${MAX_PING_MS} ms.`);
        }

        let monitor = await store.findOne("monitor", " push_token = ? AND active = 1 ", [pushToken]);

        if (!monitor || !(await Monitor.isParentActive(monitor.id, store))) {
            throw new Error("Monitor not found or not active.");
        }
        const monitorID = monitor.id;

        await heartbeatData.runOperation(monitorID, async () => {
            // Reload inside the per-monitor queue so concurrent push requests see the latest monitor configuration.
            monitor = await store.findOne("monitor", " id = ? AND active = 1 ", [monitorID]);
            if (!monitor || !(await Monitor.isParentActive(monitorID, store))) {
                throw new Error("Monitor not found or not active.");
            }
            monitor.normalizeRuntimeConfig();

            const previousHeartbeat = await heartbeatData.latest(monitorID);

            let isFirstBeat = true;

            let model = store.createModel("heartbeat");
            model.time = store.isoDateTimeMillis(dayjs.utc());
            model.monitor_id = monitorID;
            model.ping = ping;
            model.msg = msg;
            model.downCount = 0;

            if (previousHeartbeat) {
                isFirstBeat = false;
                model.duration = dayjs(model.time).diff(dayjs(previousHeartbeat.time), "second");
            }

            if (await Monitor.isUnderMaintenance(store, monitor.id, server)) {
                model.msg = "Monitor under maintenance";
                model.status = MAINTENANCE;
            } else {
                determineStatus(statusFromParam, previousHeartbeat, monitor.maxretries, monitor.isUpsideDown(), model);
            }

            log.debug("router", `/api/push/ called at ${dayjs().format("YYYY-MM-DD HH:mm:ss.SSS")}`);
            log.debug("router", "PreviousStatus: " + previousHeartbeat?.status);
            log.debug("router", "Current Status: " + model.status);

            model.important = Monitor.isImportantBeat(isFirstBeat, previousHeartbeat?.status, model.status);
            let shouldNotify = false;
            let notificationsToSend;

            if (Monitor.isImportantForNotification(isFirstBeat, previousHeartbeat?.status, model.status)) {
                shouldNotify = true;
            } else if (model.status === DOWN) {
                notificationsToSend = await Monitor.getNotificationListForResend(
                    monitor,
                    store,
                    model.time,
                    PUSH_RESEND_TOLERANCE_MS
                );
            }

            if (notificationsToSend?.length) {
                log.debug("monitor", `[${monitor.name}] sendNotification again`);
                shouldNotify = true;
            }

            await heartbeatData.commitWrite(model);

            if (shouldNotify) {
                log.debug("monitor", `[${monitor.name}] sendNotification`);
                await Monitor.sendNotification(isFirstBeat, monitor, model, store, server, notificationsToSend);
            }

            server.io.to(monitor.user_id).emit("heartbeat", model.toJSON());

            await Monitor.sendStats(heartbeatData, server.io, monitor.id, monitor.user_id, settings, server.runtime);
        });

        return jsonResponse(
            {
                ok: true,
            },
            {
                disableFrameSameOrigin,
            }
        );
    } catch (e) {
        return jsonResponse(
            {
                ok: false,
                msg: e.message,
            },
            {
                status: 404,
                disableFrameSameOrigin,
            }
        );
    }
}

/**
 * Determines the status of the next beat in the push route handling.
 * @param {string} status The reported new status.
 * @param {object} previousHeartbeat The previous heartbeat object.
 * @param {number} maxretries The maximum number of retries allowed.
 * @param {boolean} isUpsideDown Indicates if the monitor is upside down.
 * @param {object} model The new heartbeat object.
 * @returns {void}
 */
function determineStatus(status, previousHeartbeat, maxretries, isUpsideDown, model) {
    if (isUpsideDown) {
        status = flipStatus(status);
    }

    if (previousHeartbeat) {
        if (previousHeartbeat.status === UP && status === DOWN) {
            if (maxretries > 0 && previousHeartbeat.retries < maxretries) {
                model.retries = previousHeartbeat.retries + 1;
                model.status = PENDING;
            } else {
                model.retries = 0;
                model.status = DOWN;
            }
        } else if (previousHeartbeat.status === PENDING && status === DOWN && previousHeartbeat.retries < maxretries) {
            model.retries = previousHeartbeat.retries + 1;
            model.status = PENDING;
        } else if (status === DOWN) {
            model.retries = previousHeartbeat.retries + 1;
            model.status = status;
        } else {
            model.retries = 0;
            model.status = status;
        }
    } else if (status === DOWN && maxretries > 0) {
        model.retries = 1;
        model.status = PENDING;
    } else {
        model.retries = 0;
        model.status = status;
    }
}

export function handleApiRequest(request, { server, store, heartbeatData, settings, disableFrameSameOrigin }) {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/push\/([^/]+)$/);
    if (!match) {
        return null;
    }
    const pushToken = decodePathParam(match[1]);
    return pushResponse(url, pushToken, server, store, heartbeatData, settings, disableFrameSameOrigin);
}
