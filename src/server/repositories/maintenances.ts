import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { lineage } from "@/server/monitor-tree";
import { findsRow, FoundRow, IdRow, storedTable } from "@/server/repositories/stored-table";
import { lineageOf } from "@/server/services/active-groups";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class MaintenanceNotFound extends Schema.TaggedError<MaintenanceNotFound>()("MaintenanceNotFound", {
    message: Schema.String,
}) {}

dayjs.extend(utc);

const columns = [
    "title",
    "description",
    "user_id",
    "active",
    "strategy",
    "start_date",
    "end_date",
    "start_time",
    "end_time",
    "weekdays",
    "days_of_month",
    "interval_day",
    "cron",
    "timezone",
    "duration",
    "last_start_date",
] as const;

/** The stored row. Its dates can be texts, or numbers that another program stored. */
export interface MaintenanceRow {
    readonly id: number;
    readonly title: unknown;
    readonly description: unknown;
    readonly user_id: unknown;
    readonly active: unknown;
    readonly strategy: unknown;
    readonly start_date: unknown;
    readonly end_date: unknown;
    readonly start_time: unknown;
    readonly end_time: unknown;
    readonly weekdays: unknown;
    readonly days_of_month: unknown;
    readonly interval_day: unknown;
    readonly cron: unknown;
    readonly timezone: unknown;
    readonly duration: unknown;
    readonly last_start_date: unknown;
}

/** Only the named columns are written. A column without a value is not the same as one that is missing here. */
export type MaintenanceValues = Partial<Omit<MaintenanceRow, "id">>;

const maintenances = storedTable("maintenance", columns);

/** A linked monitor. The number is not checked further, so that one odd ID does not hide the others. */
const LinkedMonitor = Schema.Struct({ id: Schema.Number });

const Link = Schema.Struct({ monitor_id: Schema.Unknown, maintenance_id: Schema.Unknown });

const instantOf = (start: unknown) =>
    typeof start === "string" || typeof start === "number" ? dayjs.utc(start).valueOf() : Number.NaN;

/** The later of two starts of a window. One that nobody can read loses, and the second one wins a tie. */
export const newerStart = <Start>(first: Start, second: Start) =>
    instantOf(first) > instantOf(second) || Number.isNaN(instantOf(second)) ? first : second;

const namedColumns = (values: MaintenanceValues) => columns.filter((column) => Object.hasOwn(values, column));
const boundValues = (values: MaintenanceValues) => namedColumns(values).map((column) => values[column] ?? null);

/** The maintenances of each account, and the monitors that each of them covers. */
export class MaintenanceRepository extends Context.Service<
    MaintenanceRepository,
    {
        /** The maintenances of all accounts. */
        readonly list: Effect.Effect<ReadonlyArray<MaintenanceRow>, SqliteError>;
        find(id: number): Effect.Effect<MaintenanceRow, MaintenanceNotFound | SqliteError>;
        add(values: MaintenanceValues, monitorIDs: ReadonlyArray<number>): Effect.Effect<number, SqliteError>;
        /** With `null`, it keeps its monitors. A newer start of a window, which a job stored meanwhile, stays. */
        change(
            id: number,
            values: MaintenanceValues,
            monitorIDs: ReadonlyArray<number> | null
        ): Effect.Effect<void, MaintenanceNotFound | SqliteError>;
        /** Stores what a start changed. An edit can store the other columns meanwhile, and a delete can remove the row. */
        saveStart(
            id: number,
            values: Pick<MaintenanceValues, "last_start_date" | "cron" | "timezone" | "duration">
        ): Effect.Effect<void, SqliteError>;
        /**
         * Stores the start of a window that a job opened. `previous` is the start that the job knew. If an edit has stored
         * another one meanwhile, the newer one stays. `isCurrent` is asked in the transaction, because the database can be
         * replaced while this waits for it.
         */
        saveOpening(
            id: number,
            starts: { readonly start: unknown; readonly previous: unknown },
            isCurrent: () => boolean
        ): Effect.Effect<void, SqliteError>;
        pause(id: number, userID: number | null): Effect.Effect<void, MaintenanceNotFound | SqliteError>;
        delete(id: number, userID: number | null): Effect.Effect<void, MaintenanceNotFound | SqliteError>;
        ownsMonitor(monitorID: number, userID: number | null): Effect.Effect<boolean, SqliteError>;
        monitorsOf(id: number): Effect.Effect<ReadonlyArray<{ readonly id: number }>, SqliteError>;
        /** The maintenances of a monitor and of the groups above it. */
        covering(monitorID: number): Effect.Effect<ReadonlyArray<number>, SqliteError>;
        replaceMonitors(id: number, monitorIDs: ReadonlyArray<number>): Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/repositories/MaintenanceRepository") {
    static readonly layer = Layer.effect(
        MaintenanceRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const notFound = new MaintenanceNotFound({ message: "Maintenance not found" });

            const update = (id: number, values: MaintenanceValues) =>
                findsRow(
                    sqlite,
                    `UPDATE maintenance SET ${namedColumns(values)
                        .map((column) => `${column} = ?`)
                        .join(", ")} WHERE id = ? RETURNING 1 AS found`,
                    [...boundValues(values), id]
                );

            const writeMonitors = Effect.fnUntraced(function* (id: number, monitorIDs: ReadonlyArray<number>) {
                yield* sqlite.exec("DELETE FROM monitor_maintenance WHERE maintenance_id = ?", [id]);
                for (const monitorID of monitorIDs) {
                    yield* sqlite.exec("INSERT INTO monitor_maintenance (maintenance_id, monitor_id) VALUES (?, ?)", [
                        id,
                        monitorID,
                    ]);
                }
            });

            const changeOwn = Effect.fnUntraced(function* (statement: string, id: number, userID: number | null) {
                const own = `${statement} WHERE id = ? AND user_id = ? RETURNING 1 AS found`;
                if (!(yield* findsRow(sqlite, own, [id, userID]))) {
                    return yield* notFound;
                }
            });

            return MaintenanceRepository.of({
                list: maintenances.find(sqlite),
                find: Effect.fn("MaintenanceRepository.find")(function* (id: number) {
                    return (yield* maintenances.findFirst(sqlite, "id = ?", [id])) ?? (yield* notFound);
                }),
                add: Effect.fn("MaintenanceRepository.add")(
                    (values: MaintenanceValues, monitorIDs: ReadonlyArray<number>) =>
                        sqlite.transaction(
                            Effect.gen(function* () {
                                const names = namedColumns(values);
                                const [{ id }] = yield* sqlite.query(
                                    IdRow,
                                    `INSERT INTO maintenance (${names.join(", ")})
                                     VALUES (${names.map(() => "?").join(", ")}) RETURNING id`,
                                    boundValues(values)
                                );
                                yield* writeMonitors(id, monitorIDs);
                                return id;
                            })
                        )
                ),
                change: Effect.fn("MaintenanceRepository.change")(
                    (id: number, values: MaintenanceValues, monitorIDs: ReadonlyArray<number> | null) =>
                        sqlite.transaction(
                            Effect.gen(function* () {
                                const row =
                                    (yield* maintenances.findFirst(sqlite, "id = ?", [id])) ?? (yield* notFound);
                                const start = newerStart(row.last_start_date, values.last_start_date);
                                yield* update(id, { ...values, last_start_date: start });
                                if (monitorIDs !== null) {
                                    yield* writeMonitors(id, monitorIDs);
                                }
                            })
                        )
                ),
                saveStart: Effect.fn("MaintenanceRepository.saveStart")((id: number, values: MaintenanceValues) =>
                    Effect.asVoid(update(id, values))
                ),
                saveOpening: Effect.fn("MaintenanceRepository.saveOpening")(
                    (
                        id: number,
                        { start, previous }: { readonly start: unknown; readonly previous: unknown },
                        isCurrent: () => boolean
                    ) =>
                        sqlite.transaction(
                            Effect.gen(function* () {
                                const row = isCurrent() ? yield* maintenances.findFirst(sqlite, "id = ?", [id]) : null;
                                if (row) {
                                    const stored = row.last_start_date;
                                    const isUnchanged = stored === (previous ?? null);
                                    yield* update(id, {
                                        last_start_date: isUnchanged ? start : newerStart(stored, start),
                                    });
                                }
                            })
                        )
                ),
                pause: Effect.fn("MaintenanceRepository.pause")((id: number, userID: number | null) =>
                    changeOwn("UPDATE maintenance SET active = 0", id, userID)
                ),
                delete: Effect.fn("MaintenanceRepository.delete")((id: number, userID: number | null) =>
                    changeOwn("DELETE FROM maintenance", id, userID)
                ),
                // Not `findsRow`, which takes the write lock.
                ownsMonitor: Effect.fn("MaintenanceRepository.ownsMonitor")(
                    (monitorID: number, userID: number | null) =>
                        Effect.map(
                            sqlite.getAll(FoundRow, "SELECT 1 AS found FROM monitor WHERE id = ? AND user_id = ?", [
                                monitorID,
                                userID,
                            ]),
                            (rows) => rows.length > 0
                        )
                ),
                monitorsOf: Effect.fn("MaintenanceRepository.monitorsOf")((id: number) =>
                    sqlite.getAll(
                        LinkedMonitor,
                        `SELECT monitor.id FROM monitor_maintenance mm JOIN monitor ON mm.monitor_id = monitor.id
                         WHERE mm.maintenance_id = ?`,
                        [id]
                    )
                ),
                covering: Effect.fnUntraced(function* (monitorID: number) {
                    const links = yield* sqlite.getAll(
                        Link,
                        `SELECT monitor_id, maintenance_id FROM monitor_maintenance WHERE monitor_id IN ${lineage("?")}`,
                        [monitorID]
                    );
                    if (links.length === 0) {
                        return [];
                    }
                    // The query also finds the rest of a loop of groups, which counts as not above the monitor.
                    const groups = (yield* lineageOf(sqlite, monitorID)).groupIDs(monitorID);
                    return links
                        .filter(({ monitor_id }) => [monitorID, ...groups].includes(Number(monitor_id)))
                        .map(({ maintenance_id }) => Number(maintenance_id));
                }),
                replaceMonitors: Effect.fn("MaintenanceRepository.replaceMonitors")(
                    (id: number, monitorIDs: ReadonlyArray<number>) => sqlite.transaction(writeMonitors(id, monitorIDs))
                ),
            });
        })
    );
}
