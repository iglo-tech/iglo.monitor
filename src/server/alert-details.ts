import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { SQL_DATETIME_FORMAT } from "@/constants";
import timezone from "@/modules/dayjs/plugin/timezone";
import Monitor from "@/server/model/monitor";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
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
    toJSONAsync(options: { decodeResponse: true }): Promise<Omit<HeartbeatDetails, "status">>;
}

/** What an alert says about the monitor and the result. Read when it is sent. */
export const alertDetails =
    (
        server: AlertServer,
        store: Pick<SQLiteStore, "getAll">,
        monitor: AlertMonitor,
        heartbeat: AlertHeartbeat
    ): StatusAlert["details"] =>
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
