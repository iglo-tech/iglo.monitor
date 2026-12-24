import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import { legacyRequest, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

interface ChartPoint {
    readonly timestamp: number;
}

/** The part of the heartbeat data plane that the charts need, until #115 replaces it. */
interface ChartData {
    uptime: {
        get(
            monitorID: number
        ): Promise<{ getDataArray(count: number, unit: "minute" | "hour" | "day"): ReadonlyArray<ChartPoint> }>;
    };
}

const MonitorRow = Schema.Struct({ id: Schema.Number });
const decodePeriod = Schema.decodeUnknownOption(Schema.Union([Schema.Number, Schema.String]));

/** How many points of which length cover this number of hours. */
function resolution(hours: number) {
    if (hours <= 24) {
        return [hours * 60, "minute"] as const;
    }
    return hours <= 720 ? ([hours, "hour"] as const) : ([hours / 24, "day"] as const);
}

export function chartSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<Sqlite>,
    heartbeatData: ChartData
): void {
    onRequest(
        runtime,
        socket,
        { event: "getMonitorChartData", argumentCount: 2 },
        Effect.fnUntraced(
            function* (userID, [monitorID, sentPeriod]) {
                // Not every value that a client sends can be turned into text.
                const id = yield* legacyRequest(() => String(monitorID));
                yield* Effect.logDebug(`Get Monitor Chart Data: ${id} User ID: ${userID}`);
                const period = decodePeriod(sentPeriod);
                if (Option.isNone(period)) {
                    return yield* new RequestRefused({ message: "Invalid period." });
                }
                const sqlite = yield* Sqlite;
                const [monitor] = yield* sqlite.getAll(
                    MonitorRow,
                    "SELECT id FROM monitor WHERE id = ? AND user_id = ?",
                    [monitorID, userID]
                );
                if (monitor === undefined) {
                    return yield* new RequestRefused({ message: "You do not own this monitor." });
                }
                const calculator = yield* legacyRequest(() => heartbeatData.uptime.get(monitor.id));
                const [count, unit] = resolution(Number(period.value));
                return { data: yield* legacyRequest(() => calculator.getDataArray(count, unit)) };
            },
            Effect.annotateLogs(logModule("monitor"))
        )
    );
}
