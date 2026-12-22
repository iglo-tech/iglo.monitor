// @ts-nocheck
"use strict";

import Monitor from "@/server/model/monitor";
import dayjs from "dayjs";
import { UP, MAINTENANCE, DOWN, PENDING } from "@/constants";
import { flipStatus } from "@/util/status";
import { log } from "@/server/logger";
import { decodePathParam, jsonResponse } from "@/server/bun-response";

async function pushResponse(url, pushToken, server, store, heartbeatData, settings, disableFrameSameOrigin) {
    try {
        let msg = url.searchParams.get("msg") || "OK";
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

        const monitor = await store.findOne("monitor", " push_token = ? AND active = 1 ", [pushToken]);

        if (!monitor) {
            throw new Error("Monitor not found or not active.");
        }
        monitor.normalizeRuntimeConfig();

        await heartbeatData.runOperation(monitor.id, async () => {
            const previousHeartbeat = await heartbeatData.latest(monitor.id);

            let isFirstBeat = true;

            let bean = store.dispense("heartbeat");
            bean.time = store.isoDateTimeMillis(dayjs.utc());
            bean.monitor_id = monitor.id;
            bean.ping = ping;
            bean.msg = msg;
            bean.downCount = previousHeartbeat?.downCount || 0;

            if (previousHeartbeat) {
                isFirstBeat = false;
                bean.duration = dayjs(bean.time).diff(dayjs(previousHeartbeat.time), "second");
            }

            if (await Monitor.isUnderMaintenance(store, monitor.id, server)) {
                msg = "Monitor under maintenance";
                bean.status = MAINTENANCE;
            } else {
                determineStatus(statusFromParam, previousHeartbeat, monitor.maxretries, monitor.isUpsideDown(), bean);
            }

            log.debug("router", `/api/push/ called at ${dayjs().format("YYYY-MM-DD HH:mm:ss.SSS")}`);
            log.debug("router", "PreviousStatus: " + previousHeartbeat?.status);
            log.debug("router", "Current Status: " + bean.status);

            bean.important = Monitor.isImportantBeat(isFirstBeat, previousHeartbeat?.status, bean.status);
            let shouldNotify = false;

            if (Monitor.isImportantForNotification(isFirstBeat, previousHeartbeat?.status, bean.status)) {
                bean.downCount = 0;
                shouldNotify = true;
            } else if (bean.status === DOWN && monitor.resendInterval > 0) {
                ++bean.downCount;
                if (bean.downCount >= monitor.resendInterval) {
                    log.debug(
                        "monitor",
                        `[${monitor.name}] sendNotification again: Down Count: ${bean.downCount} | Resend Interval: ${monitor.resendInterval}`
                    );
                    shouldNotify = true;
                    bean.downCount = 0;
                }
            }

            await heartbeatData.commitWrite(bean);

            if (shouldNotify) {
                log.debug("monitor", `[${monitor.name}] sendNotification`);
                await Monitor.sendNotification(isFirstBeat, monitor, bean, store, server);
            }

            server.io.to(monitor.user_id).emit("heartbeat", bean.toJSON());

            await Monitor.sendStats(heartbeatData, server.io, monitor.id, monitor.user_id, settings);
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
 * @param {object} bean The new heartbeat object.
 * @returns {void}
 */
function determineStatus(status, previousHeartbeat, maxretries, isUpsideDown, bean) {
    if (isUpsideDown) {
        status = flipStatus(status);
    }

    if (previousHeartbeat) {
        if (previousHeartbeat.status === UP && status === DOWN) {
            if (maxretries > 0 && previousHeartbeat.retries < maxretries) {
                bean.retries = previousHeartbeat.retries + 1;
                bean.status = PENDING;
            } else {
                bean.retries = 0;
                bean.status = DOWN;
            }
        } else if (previousHeartbeat.status === PENDING && status === DOWN && previousHeartbeat.retries < maxretries) {
            bean.retries = previousHeartbeat.retries + 1;
            bean.status = PENDING;
        } else if (status === DOWN) {
            bean.retries = previousHeartbeat.retries + 1;
            bean.status = status;
        } else {
            bean.retries = 0;
            bean.status = status;
        }
    } else if (status === DOWN && maxretries > 0) {
        bean.retries = 1;
        bean.status = PENDING;
    } else {
        bean.retries = 0;
        bean.status = status;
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
