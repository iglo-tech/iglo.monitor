import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import { SQL_DATETIME_FORMAT } from "@/constants";
import timezone from "@/modules/dayjs/plugin/timezone";
import { sentBeat } from "@/server/heartbeat-list";
import { monitorJson, readRelations } from "@/server/monitor-json";
import type { PlainMonitor } from "@/server/monitor-record";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import type { RecordedBeat } from "@/server/repositories/heartbeats";
import { errorMessage } from "@/server/services/error-message";
import { AlertNotPrepared } from "@/server/services/monitor-alerts";
import { unpackResponse } from "@/server/stored-response";

dayjs.extend(utc);
dayjs.extend(timezone);

/** The timezone of the server, until it is a service. */
export interface TimezoneServer {
    getTimezone(): Promise<string>;
    /** Of the timezone that `getTimezone` returned last. */
    getTimezoneOffset(): string;
}

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) => new AlertNotPrepared({ message: errorMessage(cause), cause }),
    });

/** What an alert says about the monitor and the result. */
export const alertDetails = Effect.fnUntraced(
    function* (server: TimezoneServer, monitor: PlainMonitor, beat: RecordedBeat) {
        const response = yield* attempt(() => unpackResponse(beat.response));
        const relations = yield* readRelations([monitor.id]);
        const zone = yield* attempt(() => server.getTimezone());
        const heartbeat = {
            ...sentBeat(beat),
            response,
            timezone: zone,
            timezoneOffset: server.getTimezoneOffset(),
            localDateTime: dayjs.utc(beat.time).tz(zone).format(SQL_DATETIME_FORMAT),
        };
        return {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The providers read text, but a database can hold anything.
            monitor: () => monitorJson(monitor, relations, false) as MonitorDetails,
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The message of a real browser is its HTTP status, a number.
            heartbeat: heartbeat as Omit<HeartbeatDetails, "status">,
        };
    },
    Effect.mapError((error) =>
        error._tag === "AlertNotPrepared" ? error : new AlertNotPrepared({ message: error.message, cause: error })
    )
);
