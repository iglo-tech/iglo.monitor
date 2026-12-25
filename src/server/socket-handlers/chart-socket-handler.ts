import * as Effect from "effect/Effect";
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
/** SQLite compares a number with its text, so "5" is the monitor 5. `null` is no monitor and no period. */
const NumberOrText = Schema.NullOr(Schema.Union([Schema.Number, Schema.String]));
const ChartArguments = Schema.Tuple([NumberOrText, NumberOrText]);

/** The server keeps daily statistics for 365 days. */
const MAX_PERIOD = 365 * 24;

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
        { event: "getMonitorChartData", args: ChartArguments },
        Effect.fnUntraced(
            function* (userID, [monitorID, period]) {
                yield* Effect.logDebug(`Get Monitor Chart Data: ${monitorID} User ID: ${userID}`);
                if (period === null) {
                    return yield* new RequestRefused({ message: "Invalid period." });
                }
                const hours = Number(period);
                if (!(hours > 0 && hours <= MAX_PERIOD)) {
                    return yield* new RequestRefused({
                        message: `The period must be more than 0 and at most ${MAX_PERIOD} hours.`,
                    });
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
                const [count, unit] = resolution(hours);
                return { data: yield* legacyRequest(() => calculator.getDataArray(count, unit)) };
            },
            Effect.annotateLogs(logModule("monitor"))
        )
    );
}
