import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendHeartbeatList } from "@/server/client";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { log } from "@/server/logger";
import { clearWithStoppedMonitors } from "@/server/monitor-clear";
import { readMonitorID } from "@/server/monitor-id";
import type { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { LoadedMonitor } from "@/server/services/monitor-runner";
import { checkLogin } from "@/server/socket-auth";

type ClearUserID = number | null;

type ClearAck = { ok: true } | { ok: false; msg: unknown };

type ClearCallback = (ack: ClearAck) => void;

type ClearSocket = {
    userID: ClearUserID;
    on(
        event: "clearEvents" | "clearHeartbeats",
        listener: (monitorID: number, callback: ClearCallback) => Promise<void>
    ): unknown;
    on(event: "clearStatistics", listener: (callback: ClearCallback) => Promise<void>): unknown;
};

/** The clearing stops monitors outside their turns, so a pause during it is undone by the restart (#112). */
type ClearableMonitors = Pick<MonitorLifecycleClient, "loaded" | "start" | "stopNow">;

/**
 * Returns the `message` of a thrown value. `null` and `undefined` are rethrown, so no acknowledgement is sent for them.
 */
function errorMessage(error: unknown): unknown {
    if (error === null || error === undefined) {
        throw error;
    }
    if (typeof error !== "object" && typeof error !== "function") {
        return undefined;
    }
    return Reflect.get(error, "message");
}

/**
 * Register socket events that clear monitor history and statistics.
 *
 * @param socket Socket.io-compatible socket
 * @param heartbeatData Runtime heartbeat data plane
 * @param io Runtime socket adapter
 * @param monitors The loaded monitors and their restart
 */
export function clearSocketHandler(
    socket: ClearSocket,
    heartbeatData: HeartbeatDataPlane,
    io: BunRealtimeAdapter,
    monitors: ClearableMonitors
): void {
    socket.on("clearEvents", async (monitorID, callback) => {
        try {
            checkLogin(socket);

            log.info("manage", `Clear Events Monitor: ${monitorID} User ID: ${socket.userID}`);

            await heartbeatData.clearEvents(socket.userID, monitorID);

            callback({
                ok: true,
            });
        } catch (e: unknown) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("clearHeartbeats", async (sentID, callback) => {
        try {
            checkLogin(socket);

            const { userID } = socket;
            const monitorID = readMonitorID(sentID);

            log.info("manage", `Clear Heartbeats Monitor: ${monitorID} User ID: ${userID}`);

            const ownedMonitors = (await monitors.loaded()).filter(
                (monitor) => monitor.id === monitorID && monitor.user_id === userID
            );
            await clearWithStoppedMonitors(
                ownedMonitors,
                (monitor: LoadedMonitor) => monitors.stopNow(monitor),
                () => heartbeatData.clearMonitor(userID, monitorID),
                (monitor: LoadedMonitor) => monitors.start(userID, monitor.id)
            );

            await sendHeartbeatList(heartbeatData, io, { userID }, monitorID, true, true);

            callback({
                ok: true,
            });
        } catch (e: unknown) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("clearStatistics", async (callback) => {
        try {
            checkLogin(socket);

            const { userID } = socket;

            log.info("manage", `Clear Statistics User ID: ${userID}`);

            const ownedMonitors = (await monitors.loaded()).filter((monitor) => monitor.user_id === userID);
            await clearWithStoppedMonitors(
                ownedMonitors,
                (monitor: LoadedMonitor) => monitors.stopNow(monitor),
                () => heartbeatData.clearAll(userID),
                (monitor: LoadedMonitor) => monitors.start(userID, monitor.id)
            );

            callback({
                ok: true,
            });
        } catch (e: unknown) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });
}
