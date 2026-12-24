import {
    monitorPropertyColumns,
    monitorSnakePrecedenceColumns,
    normalizeBoolean,
    normalizeMonitorColumnValue,
} from "@/db/schema/column-metadata";
import { expectedTableColumns } from "@/db/schema/expected-schema";
import type { SQLiteModel } from "@/server/sqlite-model";

export type ModelRow = Record<string, unknown>;
export type ModelConstructor = new () => SQLiteModel;
type TablePropertyColumns = Record<string, string>;
type ExpectedColumns = Record<string, ReadonlyArray<string>>;

const monitorColumns: TablePropertyColumns = monitorPropertyColumns;
const monitorMappedNames = new Set(Object.entries(monitorColumns).flat());

// Generic camelCase -> snake_case aliases for tables whose model fields use camelCase.
const tablePropertyColumns: Record<string, TablePropertyColumns> = {
    monitor: monitorColumns,
    stat_daily: {
        pingMin: "ping_min",
        pingMax: "ping_max",
        monitorId: "monitor_id",
    },
    stat_hourly: {
        pingMin: "ping_min",
        pingMax: "ping_max",
        monitorId: "monitor_id",
    },
    stat_minutely: {
        pingMin: "ping_min",
        pingMax: "ping_max",
        monitorId: "monitor_id",
    },
};
const expectedColumns = expectedTableColumns as ExpectedColumns;

function resolveMonitorField(
    row: ModelRow,
    property: string,
    column: string,
    { forStore = false }: { forStore?: boolean } = {}
): unknown {
    const hasColumn = forStore ? row[column] !== undefined : row[column] !== undefined && row[column] !== null;
    const hasProperty = forStore ? row[property] !== undefined : row[property] !== undefined && row[property] !== null;

    if (!hasColumn && !hasProperty) {
        return undefined;
    }

    let raw: unknown;
    if (forStore) {
        const preferColumn = monitorSnakePrecedenceColumns.has(column);
        raw = preferColumn && hasColumn ? row[column] : hasProperty ? row[property] : row[column];
    } else {
        raw = hasColumn ? row[column] : row[property];
    }

    return normalizeMonitorColumnValue(column, raw);
}

// Both names of a column share one value on a loaded monitor, so a write through either name is what gets saved.
const monitorAliases = Object.entries(monitorColumns).map(([property, column]) => ({
    property,
    column,
    descriptor: {
        configurable: true,
        enumerable: true,
        get(this: SQLiteModel) {
            return this[column];
        },
        set(this: SQLiteModel, value: unknown) {
            this[column] = value;
        },
    },
}));

function assignMonitorRow(model: SQLiteModel, row: ModelRow): void {
    Object.assign(model, row);
    for (const { property, column, descriptor } of monitorAliases) {
        const value = resolveMonitorField(row, property, column);
        if (value !== undefined) {
            model[column] = value;
            Object.defineProperty(model, property, descriptor);
        }
    }

    if (model.send_url !== undefined && model.send_url !== null) {
        model.sendUrl = normalizeBoolean(model.send_url);
    }
    if (model.custom_url !== undefined && model.custom_url !== null) {
        model.customUrl = model.custom_url;
    }
}

function camelToSnake(key: string): string {
    return key.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

export function normalizeRowForStore(table: string, row: ModelRow): ModelRow {
    // Drop internal model fields used only for serialization helpers.
    const cleaned: ModelRow = Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith("_")));

    if (table === "monitor") {
        const result: ModelRow = Object.fromEntries(
            Object.entries(cleaned).filter(([key]) => !monitorMappedNames.has(key))
        );
        for (const [property, column] of Object.entries(monitorColumns)) {
            const value = resolveMonitorField(cleaned, property, column, { forStore: true });
            if (value !== undefined) {
                result[column] = value;
            }
        }
        return result;
    }

    const propertyColumns = tablePropertyColumns[table] ?? {};
    const allowed = expectedColumns[table];
    const result: ModelRow = {};
    for (const [key, value] of Object.entries(cleaned)) {
        if (propertyColumns[key]) {
            const column = propertyColumns[key];
            if (result[column] === undefined) {
                result[column] = value;
            }
        } else if (!allowed || allowed.includes(key)) {
            result[key] = value;
        } else {
            const snake = camelToSnake(key);
            if (allowed.includes(snake)) {
                if (result[snake] === undefined) {
                    result[snake] = value;
                }
            } else {
                // Keep unknown keys. The store leaves out real columns, and filterStoreRow refuses the rest.
                result[key] = value;
            }
        }
    }
    return result;
}

export function hydrateModelFromRow(Model: ModelConstructor, table: string, row: ModelRow = {}): SQLiteModel {
    const model = new Model();
    if (table === "monitor") {
        assignMonitorRow(model, row);
    } else {
        Object.assign(model, row);
    }
    if (table === "heartbeat") {
        if (row.down_count !== undefined) {
            model.downCount = row.down_count;
        }
        model._monitorId = row.monitor_id;
        model._status = row.status;
        model._time = row.time;
        model._msg = row.msg;
        model._ping = row.ping;
        model._important = row.important;
        model._duration = row.duration;
        model._retries = row.retries;
        model._response = row.response;
    }
    return model;
}
