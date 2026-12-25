import { expectedMonitorColumns } from "@/db/schema/expected-schema";
import { legacyMonitor, legacyMonitorWith } from "@/server/legacy-monitor";
import { plainMonitor } from "@/server/monitor-config";
import type { MonitorValues, PlainMonitor, StoredMonitor } from "@/server/monitor-record";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The monitors that a check gets, for all tests in one place. A test may change one before its check. */
export type TestMonitor = { -readonly [Name in keyof PlainMonitor]: PlainMonitor[Name] };

const empty = Object.fromEntries(expectedMonitorColumns.map((column) => [column, null]));

type Row = Awaited<ReturnType<SQLiteStore["getRow"]>>;

const isStored = (row: Row): row is StoredMonitor => row !== null && "id" in row && typeof row.id === "number";

function requireMonitor(row: Row) {
    if (!isStored(row)) {
        throw new TypeError("There is no such monitor");
    }
    return row;
}

/** A stored monitor. */
export const loadMonitor = async (store: Pick<SQLiteStore, "getRow">, monitorID: number): Promise<TestMonitor> =>
    plainMonitor(requireMonitor(await store.getRow("SELECT * FROM monitor WHERE id = ?", [monitorID])));

/** A row with nothing in the other columns. */
export const storedMonitor = requireMonitor({ ...empty, id: 1, name: "monitor", type: "http", user_id: 1, active: 1 });

/** A monitor with these columns. */
export const monitorOf = (row: MonitorValues = {}): TestMonitor =>
    plainMonitor(requireMonitor({ ...storedMonitor, ...row }));

/** The same, as a type that is not rewritten reads it. */
export const checkedMonitorOf = (row?: MonitorValues) => legacyMonitor(monitorOf(row));

/** A monitor with these properties, for such a type. */
export const newMonitor = <Values extends object>(values: Values) => Object.assign(legacyMonitorWith(values), values);
