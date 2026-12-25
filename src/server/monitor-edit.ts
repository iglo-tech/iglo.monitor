import { monitorBooleanColumns, monitorPropertyColumns, normalizeBoolean } from "@/db/schema/column-metadata";
import { EDITABLE_FIELDS } from "@/server/monitor-fields";
import type { MonitorEdit, MonitorFields } from "@/server/monitor-fields";
import { describeJsonSettings } from "@/server/monitor-json-settings";
import type { MonitorValues, SavedValue, StoredMonitor } from "@/server/monitor-record";

/**
 * Edits of a stored monitor. A field that is left out keeps its value, `null` clears it, and a value replaces it.
 */

const JSON_FIELDS = new Set([
    "accepted_statuscodes",
    "kafkaProducerBrokers",
    "kafkaProducerSaslOptions",
    "rabbitmqNodes",
]);

const propertyColumns: Record<string, string | undefined> = monitorPropertyColumns;

const columnOf = (field: string) =>
    field === "accepted_statuscodes" ? "accepted_statuscodes_json" : (propertyColumns[field] ?? field);

/** A list or an object is stored as text. */
function toSaved(field: string, value: unknown): SavedValue {
    if (field === "conditions") {
        return JSON.stringify(value ?? []);
    }
    if (JSON_FIELDS.has(field)) {
        return JSON.stringify(value);
    }
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : null;
}

const editable = new Set(EDITABLE_FIELDS);

/** The columns of the sent fields. The others may have changed since the monitor was read. */
export const sentColumns = (sent: MonitorFields): MonitorValues =>
    Object.fromEntries(
        Object.entries(sent).flatMap(([field, value]) => {
            if (value === undefined || !editable.has(field)) {
                return [];
            }
            const isNoProxy = field === "proxyId" && !Number.isInteger(value);
            return [[columnOf(field), isNoProxy ? null : toSaved(field, value)]];
        })
    );

export type SavedRow = Record<string, SavedValue>;

/** The columns as they are stored, without those that have no value yet. */
export const storedColumns = (monitor: MonitorValues): SavedRow =>
    Object.fromEntries(
        Object.entries(monitor).flatMap(([column, value]) =>
            value === undefined ? [] : [[column, monitorBooleanColumns.has(column) ? normalizeBoolean(value) : value]]
        )
    );

/**
 * The columns to save: those of the sent fields, and those that the server has changed itself, for example because the
 * new type allows only whole seconds. `previous` is the monitor before the edit.
 */
export function findChange(row: SavedRow, previous: MonitorValues, sent: MonitorValues) {
    const before = storedColumns(previous);
    return Object.fromEntries(
        Object.entries(row).filter(([column, value]) => column in sent || value !== before[column])
    );
}

/**
 * The complete monitor as its checks against other rows need it. A Docker host or remote browser that was left out
 * counts only if the type uses it, because the user could not see and correct it otherwise. The group and the
 * notifications count only if they were sent, because they stay as they are. So does a proxy that is sent unchanged: the
 * form sends it for every type, but shows it only for those that use it, which check it again.
 */
export function describeEdited(monitor: MonitorValues, sent: MonitorEdit, previous: StoredMonitor) {
    const reference = (field: "docker_host" | "remote_browser", type: string) =>
        sent[field] === undefined && monitor.type !== type ? undefined : monitor[field];
    return {
        type: String(monitor.type),
        url: monitor.url,
        ignoreTls: monitor.ignore_tls,
        // Not the value to store, which is null for anything but a number.
        proxyId: sent.proxyId === undefined ? monitor.proxy_id : sent.proxyId,
        newProxyId: sent.proxyId === previous.proxy_id ? undefined : sent.proxyId,
        rabbitmqNodes: describeJsonSettings(monitor).value("rabbitmqNodes"),
        docker_host: reference("docker_host", "docker"),
        remote_browser: reference("remote_browser", "real-browser"),
    };
}
