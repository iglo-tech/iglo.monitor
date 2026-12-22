import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendHeartbeatList } from "@/server/client";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { log } from "@/server/logger";
import { clearWithStoppedMonitors } from "@/server/monitor-clear";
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

type ClearableMonitor = {
    id: number;
    user_id: ClearUserID;
    active: number;
    stop: () => Promise<void>;
};

type ClearableServer = {
    monitorList: Record<number, ClearableMonitor>;
};

type ClearRestart = (userID: ClearUserID, monitorID: number) => Promise<void>;

/**
 * Returns the `message` of a thrown value exactly as `error.message` would, without a cast. `null` and `undefined`
 * throw here, as the property read did before, so no acknowledgement is sent for them.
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
 * @param server Runtime server owning monitor state
 * @param restartMonitor Existing monitor restart capability
 */
export function clearSocketHandler(
    socket: ClearSocket,
    heartbeatData: HeartbeatDataPlane,
    io: BunRealtimeAdapter,
    server: ClearableServer,
    restartMonitor: ClearRestart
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

    socket.on("clearHeartbeats", async (monitorID, callback) => {
        try {
            checkLogin(socket);

            log.info("manage", `Clear Heartbeats Monitor: ${monitorID} User ID: ${socket.userID}`);

            const monitor = server.monitorList[monitorID];
            const ownedMonitors = monitor?.user_id === socket.userID ? [monitor] : [];
            await clearWithStoppedMonitors(
                ownedMonitors,
                () => heartbeatData.clearMonitor(socket.userID, monitorID),
                (runningMonitor: ClearableMonitor) => restartMonitor(socket.userID, runningMonitor.id)
            );

            await sendHeartbeatList(heartbeatData, io, socket, monitorID, true, true);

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

            log.info("manage", `Clear Statistics User ID: ${socket.userID}`);

            const ownedMonitors = Object.values(server.monitorList).filter(
                (monitor) => monitor.user_id === socket.userID
            );
            await clearWithStoppedMonitors(
                ownedMonitors,
                () => heartbeatData.clearAll(socket.userID),
                (monitor: ClearableMonitor) => restartMonitor(socket.userID, monitor.id)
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
