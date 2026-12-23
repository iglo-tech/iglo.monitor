import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HeartbeatCache } from "@/server/services/heartbeat-cache";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

dayjs.extend(utc);

const KEEP_PERIOD_SETTING = "keepDataPeriodDays";
const DEFAULT_KEEP_PERIOD_DAYS = 365;
const KEEP_ROWS_PER_MONITOR = 100;

const MonitorRow = Schema.Struct({ id: Schema.Int });
// Any JSON, because clients can store any shape and every one that parseInt reads has always counted:
// `[0]` keeps all data. Replacing such a value with the default would delete history.
const KeepPeriod = Schema.UndefinedOr(Schema.Json);

// Bound as seconds so that tests control the clock. SQLite does the arithmetic, because it turns an
// out-of-range period into NULL, which matches no row.
const HOURS_AGO = "DATETIME(?, 'unixepoch', ? || ' hours')";

/** Applies the retention settings to the uptime history in `kuma.db`. */
export class DataRetention extends Context.Service<
    DataRetention,
    { readonly clearOldData: Effect.Effect<void, SettingsError | SqliteError> }
>()("iglo.monitor/jobs/DataRetention") {
    static readonly layer = Layer.effect(
        DataRetention,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const settings = yield* SettingsStore;
            const heartbeatCache = yield* HeartbeatCache;

            const clearUnimportantHeartbeats = Effect.fn("DataRetention.clearUnimportantHeartbeats")(function* () {
                const monitors = yield* sqlite.getAll(MonitorRow, "SELECT id FROM monitor");
                const nowMs = yield* Clock.currentTimeMillis;

                yield* Effect.forEach(
                    monitors,
                    ({ id }) =>
                        sqlite.exec(
                            `DELETE FROM heartbeat
                             WHERE monitor_id = ?
                             AND important = 0
                             AND time < ${HOURS_AGO}
                             AND id NOT IN (
                                 SELECT id FROM heartbeat WHERE monitor_id = ? ORDER BY time DESC LIMIT ?
                             )`,
                            [id, Math.floor(nowMs / 1000), -24, id, KEEP_ROWS_PER_MONITOR]
                        ),
                    { discard: true }
                );
            });

            const resetKeepPeriod = settings
                .set(KEEP_PERIOD_SETTING, DEFAULT_KEEP_PERIOD_DAYS, "general")
                .pipe(Effect.as(DEFAULT_KEEP_PERIOD_DAYS));

            const keepPeriodDays = Effect.gen(function* () {
                const value = yield* settings
                    .get(KEEP_PERIOD_SETTING, KeepPeriod)
                    .pipe(Effect.catchTag("SchemaError", () => Effect.succeed(Number.NaN)));
                if (value === null || value === undefined) {
                    return yield* resetKeepPeriod;
                }
                const days = Number.parseInt(String(value), 10);
                if (!Number.isFinite(days)) {
                    yield* Effect.logWarning("Failed to parse setting, resetting to default..");
                    return yield* resetKeepPeriod;
                }
                return days;
            });

            const deleteOlderThan = Effect.fn("DataRetention.deleteOlderThan")(function* (days: number) {
                const nowMs = yield* Clock.currentTimeMillis;
                yield* sqlite.exec(`DELETE FROM heartbeat WHERE time < ${HOURS_AGO}`, [
                    Math.floor(nowMs / 1000),
                    days * -24,
                ]);
                yield* sqlite.exec("DELETE FROM stat_daily WHERE timestamp < ? ", [
                    dayjs(nowMs).subtract(days, "day").utc().startOf("day").unix(),
                ]);
                yield* sqlite.exec("PRAGMA optimize;");
            });

            const clearOldData = Effect.gen(function* () {
                yield* clearUnimportantHeartbeats();
                const days = yield* keepPeriodDays;

                if (days < 1) {
                    yield* Effect.logInfo(
                        `Data deletion has been disabled as period is less than 1. Period is ${days} days.`
                    );
                } else {
                    yield* Effect.logDebug(`Clearing Data older than ${days} days...`);
                    yield* deleteOlderThan(days).pipe(
                        Effect.catchTag("SqliteError", (error) =>
                            Effect.logError(`Failed to clear old data: ${error.message}`)
                        )
                    );
                }

                yield* heartbeatCache.reset;
                yield* Effect.logDebug("Data cleared.");
            }).pipe(Effect.annotateLogs(logModule("clearOldData")), Effect.withSpan("DataRetention.clearOldData"));

            return DataRetention.of({ clearOldData });
        })
    );
}
