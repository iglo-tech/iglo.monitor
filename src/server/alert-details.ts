import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { SQL_DATETIME_FORMAT } from "@/constants";
import timezone from "@/modules/dayjs/plugin/timezone";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { monitorJson, readRelations } from "@/server/monitor-json";
import type { PlainMonitor, StoredMonitor } from "@/server/monitor-record";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import type { StatusAlert } from "@/server/services/monitor-alerts";

dayjs.extend(utc);
dayjs.extend(timezone);

export interface AlertServer {
    runtime: RepositoryRuntime;
    getTimezone(): Promise<string>;
    getTimezoneOffset(): string;
    isMaintenanceOpen(maintenanceID: number): Promise<boolean>;
}

export interface AlertMonitor {
    readonly id: number;
    /** The monitor as the check uses it, until #115 replaces the model. */
    columns(): PlainMonitor | StoredMonitor;
}

export interface AlertHeartbeat {
    toJSONAsync(options: { decodeResponse: true }): Promise<Omit<HeartbeatDetails, "status">>;
}

/** What an alert says about the monitor and the result. Read when it is sent. */
export const alertDetails =
    (server: AlertServer, monitor: AlertMonitor, heartbeat: AlertHeartbeat): StatusAlert["details"] =>
    async () => {
        const beat = await heartbeat.toJSONAsync({ decodeResponse: true });
        const relations = await server.runtime.runPromise(
            readRelations([monitor.id], (maintenanceID) => server.isMaintenanceOpen(maintenanceID))
        );
        const zone = await server.getTimezone();
        return {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The providers read text, but a database can hold anything.
            monitor: () => monitorJson(monitor.columns(), relations, false) as MonitorDetails,
            heartbeat: {
                ...beat,
                timezone: zone,
                timezoneOffset: server.getTimezoneOffset(),
                localDateTime: dayjs.utc(beat.time).tz(zone).format(SQL_DATETIME_FORMAT),
            },
        };
    };
