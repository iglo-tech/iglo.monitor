import { monitorPropertyColumns } from "@/db/schema/column-metadata";
import { EDITABLE_FIELDS } from "@/server/monitor-fields";
import { describeJsonSettings } from "@/server/monitor-json-settings";
import { normalizeRowForStore } from "@/server/sqlite-model-hydration";
import type { ModelRow } from "@/server/sqlite-model-hydration";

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

/** The text to store for a list or an object, or undefined for a field that is stored as it is. */
function toJsonText(field: string, value: unknown) {
    if (field === "conditions") {
        return JSON.stringify(value ?? []);
    }
    return JSON_FIELDS.has(field) ? JSON.stringify(value) : undefined;
}

/**
 * Puts the sent fields into a loaded or a new monitor, which can be checked then. Returns the names of the columns to
 * write. The others may have changed since the monitor was loaded.
 */
export function applyEdit(monitor: ModelRow, sent: ModelRow): Array<string> {
    const fields = EDITABLE_FIELDS.filter((field) => sent[field] !== undefined);
    for (const field of fields) {
        const isNoProxy = field === "proxyId" && !Number.isInteger(sent.proxyId);
        const value = isNoProxy ? null : (toJsonText(field, sent[field]) ?? sent[field]);
        monitor[columnOf(field)] = value;
        // A loaded monitor has no second name for a column without a value.
        if (field in propertyColumns) {
            monitor[field] = value;
        }
    }
    return fields.map(columnOf);
}

/**
 * The columns to save: those of the sent fields, and those that the server has changed itself, for example because the
 * new type allows only whole seconds. `previous` is the monitor before the edit.
 */
export function findChange(monitor: ModelRow, previous: ModelRow, sentColumns: Array<string>) {
    const before = normalizeRowForStore("monitor", previous);
    const after = normalizeRowForStore("monitor", monitor);
    const sent = new Set(sentColumns);
    return Object.fromEntries(
        Object.entries(after).filter(([column, value]) => sent.has(column) || value !== before[column])
    );
}

/**
 * The complete monitor as its checks against other rows need it. A Docker host or remote browser that was left out
 * counts only if the type uses it, because the user could not see and correct it otherwise. The group and the
 * notifications count only if they were sent, because they stay as they are. So does a proxy that is sent unchanged: the
 * form sends it for every type, but shows it only for those that use it, which check it again.
 */
export function describeEdited(monitor: ModelRow, sent: ModelRow, previous: ModelRow) {
    const reference = (field: string, type: string) =>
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
