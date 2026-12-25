import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import type * as Effect from "effect/Effect";
import { SQL_DATETIME_FORMAT } from "@/constants";
import timezone from "@/modules/dayjs/plugin/timezone";
import Monitor from "@/server/model/monitor";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import { MonitorAlerts } from "@/server/services/monitor-alerts";
import type { StatusAlert } from "@/server/services/monitor-alerts";
import type { SQLiteStore } from "@/server/sqlite-store";

dayjs.extend(utc);
dayjs.extend(timezone);

export interface AlertServer {
    getTimezone(): Promise<string>;
    getTimezoneOffset(): string;
}

export interface AlertMonitor {
    readonly id: number;
    readonly name: string;
    readonly active?: unknown;
    toJSON(
        preloadData: Awaited<ReturnType<typeof Monitor.preparePreloadData>>,
        includeSensitiveData: false
    ): MonitorDetails;
}

export interface AlertHeartbeat {
    readonly status: number;
    readonly msg?: string;
    readonly time: string;
    toJSONAsync(options: { decodeResponse: true }): Promise<HeartbeatDetails>;
}

interface Result {
    readonly monitor: AlertMonitor;
    readonly heartbeat: AlertHeartbeat;
    readonly isFirst: boolean;
    readonly repeat?: ReadonlyArray<LinkedNotification>;
}

/** The part of the runtime of the server that sends alerts. */
type Runtime = { runPromise<A, E>(effect: Effect.Effect<A, E, MonitorAlerts>): Promise<A> };

/** The alerts for code that still works with models and promises. */
export interface AlertSender {
    /** See `MonitorAlerts.due`. */
    due(monitorID: number, time: string, tolerance: number): Promise<ReadonlyArray<LinkedNotification>>;
    send(server: AlertServer, store: Pick<SQLiteStore, "getAll">, result: Result): Promise<void>;
}

const detailsOf =
    (server: AlertServer, store: Pick<SQLiteStore, "getAll">, { monitor, heartbeat }: Result): StatusAlert["details"] =>
    async () => {
        const beat = await heartbeat.toJSONAsync({ decodeResponse: true });
        const { id, active, name } = monitor;
        const preloaded = await Monitor.preparePreloadData(store, [{ id, active, name }], server);
        const zone = await server.getTimezone();
        return {
            monitor: () => monitor.toJSON(preloaded, false),
            heartbeat: {
                ...beat,
                timezone: zone,
                timezoneOffset: server.getTimezoneOffset(),
                localDateTime: dayjs.utc(beat.time).tz(zone).format(SQL_DATETIME_FORMAT),
            },
        };
    };

export const makeAlertSender = (runtime: Runtime): AlertSender => ({
    due: (monitorID, time, tolerance) =>
        runtime.runPromise(MonitorAlerts.use((alerts) => alerts.due(monitorID, time, tolerance))),
    send: (server, store, result) => {
        const { monitor, heartbeat, isFirst, repeat } = result;
        const alert: StatusAlert = {
            monitorID: monitor.id,
            monitorName: monitor.name,
            status: heartbeat.status,
            message: heartbeat.msg,
            time: heartbeat.time,
            isFirst,
            repeat,
            details: detailsOf(server, store, result),
        };
        return runtime.runPromise(MonitorAlerts.use((alerts) => alerts.send(alert)));
    },
});
