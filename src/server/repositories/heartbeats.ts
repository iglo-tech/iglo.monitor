import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import type { SentID } from "@/server/monitor-id";
import { FoundRow, IdRow } from "@/server/repositories/stored-table";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { oldestKept, UptimeExtras } from "@/server/uptime";
import type { UptimeChange, UptimeRow, UptimeUnit } from "@/server/uptime";

export class HeartbeatsNotOwned extends Schema.TaggedError<HeartbeatsNotOwned>()("HeartbeatsNotOwned", {
    message: Schema.String,
}) {}

type UserID = number | null;
/** SQLite compares it with the column, for which "5" is the same as 5. */
export type SentMonitorID = typeof SentID.Type;
/** A number that a client may have sent as text. */
export type SentNumber = number | string;

/** The result of one check. A column without a value gets the default of the table. */
export interface NewBeat {
    status: number;
    /** The time of the check in UTC, as `YYYY-MM-DD HH:mm:ss.SSS`. */
    time: string;
    important: boolean | number;
    /** Text in the database. A real browser monitor gives the HTTP status, which clients get as a number. */
    msg?: string | number | null | undefined;
    ping?: number | null | undefined;
    duration?: number | undefined;
    down_count?: number | undefined;
    retries?: number | undefined;
    response?: string | null | undefined;
}

/** The beat as it was given, with what the database added. A column that got its default is missing. */
export interface RecordedBeat extends Readonly<NewBeat> {
    readonly id: number;
    readonly monitor_id: number;
    readonly end_time: string;
}

/** Only the ID is certain, because an imported database can hold anything in the other columns. */
const BeatRow = Schema.Struct({
    id: Schema.Number,
    important: Schema.Unknown,
    monitor_id: Schema.Unknown,
    status: Schema.Unknown,
    msg: Schema.Unknown,
    time: Schema.Unknown,
    ping: Schema.Unknown,
    duration: Schema.Unknown,
    down_count: Schema.Unknown,
    end_time: Schema.Unknown,
    retries: Schema.Unknown,
    response: Schema.Unknown,
});
export type StoredBeat = typeof BeatRow.Type;

const COLUMNS = Object.keys(BeatRow.fields)
    .map((column) => `heartbeat.${column}`)
    .join(", ");
const OF_OWNER = "FROM heartbeat JOIN monitor ON monitor.id = heartbeat.monitor_id";

const CountRow = Schema.Struct({ count: Schema.Number });
const MonitorRow = Schema.Struct({ id: Schema.Number });
const TimeRow = Schema.Struct({ time: Schema.Unknown });
const StatRow = Schema.Struct({
    timestamp: Schema.Unknown,
    up: Schema.Unknown,
    down: Schema.Unknown,
    ping: Schema.Unknown,
    ping_min: Schema.Unknown,
    ping_max: Schema.Unknown,
    extras: Schema.Unknown,
});

const STAT_TABLES = { day: "stat_daily", hour: "stat_hourly", minute: "stat_minutely" } as const;
const TABLES = ["heartbeat", ...Object.values(STAT_TABLES)];

const decodeExtras = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NullOr(UptimeExtras)));
const numberOf = (value: unknown) => (typeof value === "number" ? value : 0);

const readStat = (row: typeof StatRow.Type, extras: UptimeRow["extras"]): UptimeRow => ({
    timestamp: numberOf(row.timestamp),
    up: numberOf(row.up),
    down: numberOf(row.down),
    avgPing: numberOf(row.ping),
    minPing: numberOf(row.ping_min),
    maxPing: numberOf(row.ping_max),
    extras,
});

/** The counts of a row stay right without the additional ones, so unreadable text does not stop the rest. */
const readStats = Effect.fnUntraced(function* (rows: ReadonlyArray<typeof StatRow.Type>) {
    let unreadable = 0;
    const stats = rows.map((row) => {
        if (row.extras === null) {
            return readStat(row, {});
        }
        const extras = decodeExtras(row.extras);
        unreadable += Option.isNone(extras) ? 1 : 0;
        return readStat(row, Option.getOrNull(extras) ?? {});
    });
    if (unreadable > 0) {
        yield* Effect.logWarning(`Left out the additional statistics of ${unreadable} rows that cannot be read`).pipe(
            Effect.annotateLogs(logModule("uptime-calc"))
        );
    }
    return stats;
});

const ofMonitor = (monitorID: SentMonitorID) =>
    monitorID === null ? { condition: "", params: [] } : { condition: " AND monitor_id = ?", params: [monitorID] };

/** The beats of the monitors, and their statistics per minute, hour and day. */
export class HeartbeatRepository extends Context.Service<
    HeartbeatRepository,
    {
        /** The beat with the latest time. */
        latest(monitorID: number): Effect.Effect<StoredBeat | undefined, SqliteError>;
        /** The beat that was stored last. It is another one than `latest` after the clock was set back. */
        lastStored(monitorID: number): Effect.Effect<StoredBeat | undefined, SqliteError>;
        /** The time of the last change to down. */
        lastDownTime(monitorID: number): Effect.Effect<unknown, SqliteError>;
        /** The last beats, the oldest first. */
        list(monitorID: number | string, limit: number): Effect.Effect<ReadonlyArray<StoredBeat>, SqliteError>;
        /** The beats of the last hours before `now`, in milliseconds, the oldest first. */
        recentForOwner(
            userID: UserID,
            monitorID: SentMonitorID,
            hours: SentNumber,
            now: number
        ): Effect.Effect<ReadonlyArray<StoredBeat>, SqliteError>;
        /** The number of changes of one monitor, or with `null` of all monitors of the account. */
        importantCount(userID: UserID, monitorID: SentMonitorID): Effect.Effect<number, SqliteError>;
        /** Those changes, the latest first. */
        importantPage(
            userID: UserID,
            monitorID: SentMonitorID,
            offset: SentNumber,
            count: SentNumber
        ): Effect.Effect<ReadonlyArray<StoredBeat>, SqliteError>;
        /** The statistics that count at the time `now`, in milliseconds. */
        loadStats(
            monitorID: number,
            now: number
        ): Effect.Effect<Record<UptimeUnit, ReadonlyArray<UptimeRow>>, SqliteError>;
        /**
         * Stores a beat with its statistics, and deletes statistics that are too old. Returns the ID of the beat. Call it
         * inside a transaction. It opens none of its own, because it runs for every check.
         */
        add(monitorID: number, beat: NewBeat, endTime: string, stats: UptimeChange): Effect.Effect<number, SqliteError>;
        /** Makes the changes of a monitor ordinary beats without a message. */
        clearEvents(userID: UserID, monitorID: SentMonitorID): Effect.Effect<void, HeartbeatsNotOwned | SqliteError>;
        clearMonitor(userID: UserID, monitorID: number): Effect.Effect<void, HeartbeatsNotOwned | SqliteError>;
        clearAll(userID: UserID): Effect.Effect<void, SqliteError>;
        requireOwner(userID: UserID, monitorID: SentMonitorID): Effect.Effect<void, HeartbeatsNotOwned | SqliteError>;
        /** The IDs of the monitors of an account, in their order. */
        monitorsOf(userID: UserID): Effect.Effect<ReadonlyArray<number>, SqliteError>;
    }
>()("iglo.monitor/repositories/HeartbeatRepository") {
    static readonly layer = Layer.effect(
        HeartbeatRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const first = (condition: string, params: Array<unknown>) =>
                Effect.map(
                    sqlite.getAll(BeatRow, `SELECT ${COLUMNS} FROM heartbeat WHERE ${condition} LIMIT 1`, params),
                    (rows) => rows.at(0)
                );

            const loadUnit = Effect.fnUntraced(function* (unit: UptimeUnit, monitorID: number, now: number) {
                const rows = yield* sqlite.getAll(
                    StatRow,
                    `SELECT timestamp, up, down, ping, ping_min, ping_max, extras FROM ${STAT_TABLES[unit]}
                     WHERE monitor_id = ? AND timestamp > ? ORDER BY timestamp`,
                    [monitorID, oldestKept(unit, now)]
                );
                return yield* readStats(rows);
            });

            const storeStat = (unit: UptimeUnit, monitorID: number, row: UptimeRow) =>
                sqlite.exec(
                    `INSERT INTO ${STAT_TABLES[unit]} (monitor_id, timestamp, ping, ping_min, ping_max, up, down, extras)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT (monitor_id, timestamp) DO UPDATE SET
                         ping = excluded.ping,
                         ping_min = excluded.ping_min,
                         ping_max = excluded.ping_max,
                         up = excluded.up,
                         down = excluded.down,
                         extras = excluded.extras`,
                    [
                        monitorID,
                        row.timestamp,
                        row.avgPing,
                        row.minPing,
                        row.maxPing,
                        row.up,
                        row.down,
                        Object.keys(row.extras).length > 0 ? JSON.stringify(row.extras) : null,
                    ]
                );

            const requireOwner = Effect.fn("HeartbeatRepository.requireOwner")(function* (
                userID: UserID,
                monitorID: SentMonitorID
            ): Effect.fn.Return<void, HeartbeatsNotOwned | SqliteError> {
                const sql = "SELECT 1 AS found FROM monitor WHERE id = ? AND user_id = ?";
                // Not `findsRow`, which takes the write lock.
                if ((yield* sqlite.getAll(FoundRow, sql, [monitorID, userID])).length === 0) {
                    return yield* new HeartbeatsNotOwned({ message: "You do not own this monitor." });
                }
            });

            const insertBeat = Effect.fnUntraced(function* (monitorID: number, beat: NewBeat, endTime: string) {
                const { status, time, important, msg, ping, duration, down_count, retries, response } = beat;
                const values = Object.entries({
                    monitor_id: monitorID,
                    status,
                    time,
                    end_time: endTime,
                    important,
                    msg,
                    ping,
                    duration,
                    down_count,
                    retries,
                    response,
                }).filter(([, value]) => value !== undefined);
                // `query` would open a savepoint. A missing ID stops the transaction of the caller as well.
                const [row] = yield* sqlite.getAll(
                    IdRow,
                    `INSERT INTO heartbeat (${values.map(([column]) => column).join(", ")})
                     VALUES (${values.map(() => "?").join(", ")}) RETURNING id`,
                    values.map(([, value]) => value)
                );
                return row ? row.id : yield* Effect.die(new Error("A stored heartbeat has no ID"));
            });

            return HeartbeatRepository.of({
                latest: (monitorID) => first("monitor_id = ? ORDER BY time DESC, id DESC", [monitorID]),
                lastStored: (monitorID) => first("monitor_id = ? ORDER BY id DESC", [monitorID]),
                lastDownTime: (monitorID) =>
                    Effect.map(
                        sqlite.getAll(
                            TimeRow,
                            `SELECT time FROM heartbeat WHERE monitor_id = ? AND status = ? AND important = 1
                             ORDER BY time DESC LIMIT 1`,
                            [monitorID, DOWN]
                        ),
                        (rows) => rows.at(0)?.time
                    ),
                list: Effect.fn("HeartbeatRepository.list")((monitorID: number | string, limit: number) =>
                    Effect.map(
                        sqlite.getAll(
                            BeatRow,
                            `SELECT ${COLUMNS} FROM heartbeat WHERE monitor_id = ? ORDER BY time DESC, id DESC LIMIT ?`,
                            [monitorID, limit]
                        ),
                        (rows) => [...rows].reverse()
                    )
                ),
                recentForOwner: Effect.fn("HeartbeatRepository.recentForOwner")(
                    (userID: UserID, monitorID: SentMonitorID, hours: SentNumber, now: number) =>
                        sqlite.getAll(
                            BeatRow,
                            `SELECT ${COLUMNS} ${OF_OWNER}
                             WHERE monitor_id = ? AND user_id = ? AND time > DATETIME(?, 'unixepoch', ? || ' hours')
                             ORDER BY time ASC, heartbeat.id ASC`,
                            [monitorID, userID, Math.floor(now / 1000), -Number(hours)]
                        )
                ),
                importantCount: Effect.fn("HeartbeatRepository.importantCount")(function* (
                    userID: UserID,
                    monitorID: SentMonitorID
                ) {
                    const { condition, params } = ofMonitor(monitorID);
                    const [row] = yield* sqlite.getAll(
                        CountRow,
                        `SELECT COUNT(*) AS count ${OF_OWNER} WHERE important = 1 AND user_id = ?${condition}`,
                        [userID, ...params]
                    );
                    return row?.count ?? 0;
                }),
                importantPage: Effect.fn("HeartbeatRepository.importantPage")(
                    (userID: UserID, monitorID: SentMonitorID, offset: SentNumber, count: SentNumber) => {
                        const { condition, params } = ofMonitor(monitorID);
                        return sqlite.getAll(
                            BeatRow,
                            `SELECT ${COLUMNS} ${OF_OWNER} WHERE important = 1 AND user_id = ?${condition}
                             ORDER BY time DESC LIMIT ? OFFSET ?`,
                            [userID, ...params, count, offset]
                        );
                    }
                ),
                loadStats: Effect.fn("HeartbeatRepository.loadStats")(function* (monitorID: number, now: number) {
                    return {
                        minute: yield* loadUnit("minute", monitorID, now),
                        hour: yield* loadUnit("hour", monitorID, now),
                        day: yield* loadUnit("day", monitorID, now),
                    };
                }),
                add: Effect.fnUntraced(function* (
                    monitorID: number,
                    beat: NewBeat,
                    endTime: string,
                    stats: UptimeChange
                ) {
                    const id = yield* insertBeat(monitorID, beat, endTime);
                    for (const unit of ["day", "hour", "minute"] as const) {
                        yield* storeStat(unit, monitorID, stats.buckets[unit]);
                    }
                    for (const unit of ["minute", "hour"] as const) {
                        yield* sqlite.exec(`DELETE FROM ${STAT_TABLES[unit]} WHERE monitor_id = ? AND timestamp < ?`, [
                            monitorID,
                            stats.keepFrom[unit],
                        ]);
                    }
                    return id;
                }),
                clearEvents: Effect.fn("HeartbeatRepository.clearEvents")((userID: UserID, monitorID: SentMonitorID) =>
                    sqlite.transaction(
                        Effect.andThen(
                            requireOwner(userID, monitorID),
                            sqlite.exec("UPDATE heartbeat SET msg = '', important = 0 WHERE monitor_id = ?", [
                                monitorID,
                            ])
                        )
                    )
                ),
                clearMonitor: Effect.fn("HeartbeatRepository.clearMonitor")((userID: UserID, monitorID: number) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            yield* requireOwner(userID, monitorID);
                            for (const table of TABLES) {
                                yield* sqlite.exec(`DELETE FROM ${table} WHERE monitor_id = ?`, [monitorID]);
                            }
                        })
                    )
                ),
                clearAll: Effect.fn("HeartbeatRepository.clearAll")((userID: UserID) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            for (const table of TABLES) {
                                yield* sqlite.exec(
                                    `DELETE FROM ${table} WHERE monitor_id IN (SELECT id FROM monitor WHERE user_id = ?)`,
                                    [userID]
                                );
                            }
                        })
                    )
                ),
                requireOwner,
                monitorsOf: Effect.fn("HeartbeatRepository.monitorsOf")((userID: UserID) =>
                    Effect.map(
                        sqlite.getAll(MonitorRow, "SELECT id FROM monitor WHERE user_id = ? ORDER BY id", [userID]),
                        (rows) => rows.map(({ id }) => id)
                    )
                ),
            });
        })
    );
}
