import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { heartbeatList } from "@/server/heartbeat-list";
import { MonitorID, SentID } from "@/server/monitor-id";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { HeartbeatsNotOwned } from "@/server/repositories/heartbeats";
import { Heartbeats } from "@/server/services/heartbeats";
import { logModule } from "@/server/services/logging";
import type { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { LoadedMonitor } from "@/server/services/monitor-runner";
import type { SqliteError } from "@/server/services/sqlite";
import { legacyRequest, NoArguments, onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type ClearableMonitors = Pick<MonitorLifecycleClient, "suspend">;

export function clearSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<HeartbeatRepository | Heartbeats>,
    io: BunRealtimeAdapter,
    monitors: ClearableMonitors
): void {
    /**
     * The monitors go on afterwards, also if the clearing fails. One that does not start is logged and tried again, and
     * no failure of the clearing. An interruption waits for the end, because nobody else starts them again.
     */
    const clearSuspended = Effect.fnUntraced(function* (
        userID: number,
        isAffected: (monitor: LoadedMonitor) => boolean,
        clear: Effect.Effect<void, HeartbeatsNotOwned | SqliteError, Heartbeats>
    ) {
        const resume = yield* legacyRequest(() =>
            monitors.suspend((monitor) => monitor.user_id === userID && isAffected(monitor))
        );
        yield* Effect.ensuring(clear, Effect.exit(legacyRequest(resume)));
    }, Effect.uninterruptible);

    onRequest(
        runtime,
        socket,
        { event: "clearEvents", args: Schema.Tuple([SentID]) },
        Effect.fnUntraced(
            function* (userID, [monitorID]) {
                yield* Effect.logInfo(`Clear Events Monitor: ${monitorID} User ID: ${userID}`);
                yield* HeartbeatRepository.use((beats) => beats.clearEvents(userID, monitorID));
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
                yield* clearSuspended(
                    userID,
                    ({ id }) => id === monitorID,
                    Heartbeats.use((heartbeats) => heartbeats.clearMonitor(userID, monitorID))
                );
                const list = yield* heartbeatList(monitorID);
                yield* legacyRequest(() => io.to(userID).emit("heartbeatList", monitorID, list, true));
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
                yield* clearSuspended(
                    userID,
                    () => true,
                    Heartbeats.use((heartbeats) => heartbeats.clearAll(userID))
                );
                return {};
            },
            Effect.annotateLogs(logModule("manage"))
        )
    );
}
