import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendHeartbeatList } from "@/server/client";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { clearWithStoppedMonitors } from "@/server/monitor-clear";
import { MonitorID, SentID } from "@/server/monitor-id";
import { logModule } from "@/server/services/logging";
import type { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { LoadedMonitor } from "@/server/services/monitor-runner";
import { legacyRequest, NoArguments, onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type ClearableMonitors = Pick<MonitorLifecycleClient, "loaded" | "start" | "stopNow">;

export function clearSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<never>,
    heartbeatData: HeartbeatDataPlane,
    io: BunRealtimeAdapter,
    monitors: ClearableMonitors
): void {
    const clearStopped = Effect.fnUntraced(function* (
        userID: number,
        isAffected: (monitor: LoadedMonitor) => boolean,
        clear: () => Promise<void>
    ) {
        const loaded = yield* legacyRequest(() => monitors.loaded());
        const affected = loaded.filter((monitor) => monitor.user_id === userID && isAffected(monitor));
        yield* clearWithStoppedMonitors(affected, {
            stop: (monitor) => legacyRequest(() => monitors.stopNow(monitor)),
            clear: legacyRequest(clear),
            restart: ({ id }) => legacyRequest(() => monitors.start(userID, id)),
        });
    });

    onRequest(
        runtime,
        socket,
        { event: "clearEvents", args: Schema.Tuple([SentID]) },
        Effect.fnUntraced(
            function* (userID, [monitorID]) {
                yield* Effect.logInfo(`Clear Events Monitor: ${monitorID} User ID: ${userID}`);
                yield* legacyRequest(() => heartbeatData.clearEvents(userID, monitorID));
                return {};
            },
            Effect.annotateLogs(logModule("manage"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "clearHeartbeats", args: Schema.Tuple([MonitorID]), invalid: "Invalid monitor ID." },
        Effect.fnUntraced(
            function* (userID, [monitorID]) {
                yield* Effect.logInfo(`Clear Heartbeats Monitor: ${monitorID} User ID: ${userID}`);
                yield* clearStopped(
                    userID,
                    ({ id }) => id === monitorID,
                    () => heartbeatData.clearMonitor(userID, monitorID)
                );
                yield* legacyRequest(() => sendHeartbeatList(heartbeatData, io, { userID }, monitorID, true, true));
                return {};
            },
            Effect.annotateLogs(logModule("manage"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "clearStatistics", args: NoArguments },
        Effect.fnUntraced(
            function* (userID) {
                yield* Effect.logInfo(`Clear Statistics User ID: ${userID}`);
                yield* clearStopped(
                    userID,
                    () => true,
                    () => heartbeatData.clearAll(userID)
                );
                return {};
            },
            Effect.annotateLogs(logModule("manage"))
        )
    );
}
