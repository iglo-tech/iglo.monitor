import { monitorPropertyColumns } from "@/db/schema/column-metadata";
import { describeJsonSettings } from "@/server/monitor-json-settings";
import { normalizeRowForStore } from "@/server/sqlite-model-hydration";
import type { ModelRow } from "@/server/sqlite-model-hydration";

/**
 * Edits of a stored monitor. A field that is left out keeps its value, `null` clears it, and a value replaces it.
 */

/** Everything that an edit can change, by the name that clients use. The notifications have a table of their own. */
const EDITABLE_FIELDS = [
    "name",
    "description",
    "parent",
    "type",
    "subtype",
    "url",
    "wsIgnoreSecWebsocketAcceptHeader",
    "wsSubprotocol",
    "method",
    "body",
    "ipFamily",
    "headers",
    "basic_auth_user",
    "basic_auth_pass",
    "bearer_token",
    "timeout",
    "oauth_client_id",
    "oauth_client_secret",
    "oauth_auth_method",
    "oauth_token_url",
    "oauth_scopes",
    "oauth_audience",
    "tlsCa",
    "tlsCert",
    "tlsKey",
    "interval",
    "retryInterval",
    "hostname",
    "game",
    "maxretries",
    "port",
    "location",
    "protocol",
    "keyword",
    "invertKeyword",
    "ignoreTls",
    "expiryNotification",
    "domainExpiryNotification",
    "upsideDown",
    "packetSize",
    "maxredirects",
    "accepted_statuscodes",
    "saveResponse",
    "saveErrorResponse",
    "responseMaxLength",
    "dns_resolve_type",
    "dns_resolve_server",
    "pushToken",
    "docker_container",
    "docker_host",
    "proxyId",
    "mqttUsername",
    "mqttPassword",
    "mqttTopic",
    "mqttSuccessMessage",
    "mqttCheckType",
    "mqttWebsocketPath",
    "databaseConnectionString",
    "databaseQuery",
    "authMethod",
    "authWorkstation",
    "authDomain",
    "grpcUrl",
    "grpcProtobuf",
    "grpcServiceName",
    "grpcMethod",
    "grpcBody",
    "grpcMetadata",
    "grpcEnableTls",
    "radiusUsername",
    "radiusPassword",
    "radiusCalledStationId",
    "radiusCallingStationId",
    "radiusSecret",
    "httpBodyEncoding",
    "expectedValue",
    "jsonPath",
    "kafkaProducerTopic",
    "kafkaProducerBrokers",
    "kafkaProducerAllowAutoTopicCreation",
    "kafkaProducerSaslOptions",
    "kafkaProducerMessage",
    "cacheBust",
    "kafkaProducerSsl",
    "gamedigGivenPortOnly",
    "gamedigToken",
    "remote_browser",
    "smtpSecurity",
    "snmpVersion",
    "snmpOid",
    "snmpV3Username",
    "jsonPathOperator",
    "retryOnlyOnStatusCodeFailure",
    "rabbitmqNodes",
    "rabbitmqUsername",
    "rabbitmqPassword",
    "conditions",
    "manual_status",
    "system_service_name",
    "expectedTlsAlert",
    "screenshot_delay",
    "ping_numeric",
    "ping_count",
    "ping_per_request_timeout",
];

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
 * Puts the sent fields into the loaded monitor, which is complete then and can be checked. Returns the names of the
 * columns to write. The others may have changed since the monitor was loaded.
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
