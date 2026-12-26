import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Struct from "effect/Struct";
import { monitorPropertyColumns } from "@/db/schema/column-metadata";
import { RequestRefused } from "@/server/socket-session";

/**
 * The fields of a monitor that a client sends to add or edit it. Each has one name, the one that `getMonitor` returns.
 * What a value may be beyond its type depends on the monitor, so its checks come later.
 */

/** Any single value. Numbers may come as text, and the store turns them into the type of the column. */
const Value = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null]);
const Required = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]);
const NotBlank = Schema.String.check(Schema.makeFilter((text) => text.trim() !== ""));
const Name = Schema.Union([NotBlank, Schema.Finite]);
/** Any other value, such as the text "false", would be stored as on. */
const OnOff = Schema.NullOr(Schema.Literals([true, false, 1, 0]));
/** A list or an object that is stored as JSON text. `findUnsavableSetting` compares it with the stored one. */
const Json = Schema.Unknown;

const fields = {
    description: Value,
    parent: Value,
    subtype: Value,
    url: Value,
    wsIgnoreSecWebsocketAcceptHeader: OnOff,
    wsSubprotocol: Required,
    method: Required,
    body: Value,
    ipFamily: Value,
    headers: Value,
    basic_auth_user: Value,
    basic_auth_pass: Value,
    bearer_token: Value,
    timeout: Value,
    oauth_client_id: Value,
    oauth_client_secret: Value,
    oauth_auth_method: Value,
    oauth_token_url: Value,
    oauth_scopes: Value,
    oauth_audience: Value,
    tlsCa: Value,
    tlsCert: Value,
    tlsKey: Value,
    interval: Value,
    retryInterval: Value,
    hostname: Value,
    game: Value,
    maxretries: Value,
    port: Value,
    location: Value,
    protocol: Value,
    keyword: Value,
    invertKeyword: OnOff,
    ignoreTls: OnOff,
    expiryNotification: OnOff,
    domainExpiryNotification: OnOff,
    upsideDown: OnOff,
    packetSize: Required,
    maxredirects: Value,
    accepted_statuscodes: Json,
    saveResponse: OnOff,
    saveErrorResponse: OnOff,
    responseMaxLength: Value,
    dns_resolve_type: Value,
    dns_resolve_server: Value,
    pushToken: Value,
    docker_container: Value,
    docker_host: Value,
    proxyId: Value,
    mqttUsername: Value,
    mqttPassword: Value,
    mqttTopic: Value,
    mqttSuccessMessage: Value,
    mqttCheckType: Required,
    mqttWebsocketPath: Value,
    databaseConnectionString: Value,
    databaseQuery: Value,
    authMethod: Value,
    authWorkstation: Value,
    authDomain: Value,
    grpcUrl: Value,
    grpcProtobuf: Value,
    grpcServiceName: Value,
    grpcMethod: Value,
    grpcBody: Value,
    grpcMetadata: Value,
    grpcEnableTls: OnOff,
    radiusUsername: Value,
    radiusPassword: Value,
    radiusCalledStationId: Value,
    radiusCallingStationId: Value,
    radiusSecret: Value,
    httpBodyEncoding: Value,
    expectedValue: Value,
    jsonPath: Value,
    kafkaProducerTopic: Value,
    kafkaProducerBrokers: Json,
    kafkaProducerAllowAutoTopicCreation: OnOff,
    kafkaProducerSaslOptions: Json,
    kafkaProducerMessage: Value,
    cacheBust: OnOff,
    kafkaProducerSsl: OnOff,
    gamedigGivenPortOnly: OnOff,
    gamedigToken: Value,
    remote_browser: Value,
    smtpSecurity: Value,
    snmpVersion: Value,
    snmpOid: Value,
    snmpV3Username: Value,
    jsonPathOperator: Value,
    retryOnlyOnStatusCodeFailure: OnOff,
    rabbitmqNodes: Json,
    rabbitmqUsername: Value,
    rabbitmqPassword: Value,
    conditions: Json,
    manual_status: Value,
    system_service_name: Value,
    expectedTlsAlert: Value,
    screenshot_delay: Required,
    ping_numeric: OnOff,
    ping_count: Required,
    ping_per_request_timeout: Required,
};

/** Everything that an edit can change. The notifications have a table of their own. */
export const EDITABLE_FIELDS: ReadonlyArray<string> = ["name", "type", ...Object.keys(fields)];

/**
 * What `getMonitor` and the monitor list return and no client can set. It is accepted and ignored, so that a client can
 * read a monitor, change it and send it back. A new monitor may set `active`, and an edit finds the monitor by its `id`.
 */
export const READ_ONLY_FIELDS: ReadonlyArray<string> = [
    "active",
    "childrenIDs",
    "dns_last_result",
    "forceInactive",
    "id",
    "includeSensitiveData",
    "maintenance",
    "path",
    "pathName",
    "tags",
    "unreadableSettings",
    "weight",
];

const optional = Schema.Struct(fields).mapFields(Struct.map(Schema.optional)).fields;
const notificationIDList = Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)));

const NewMonitor = Schema.Struct({
    ...optional,
    notificationIDList,
    name: Name,
    type: NotBlank,
    active: Schema.optional(Schema.Literals([true, false, 1, 0])),
});

const MonitorEdit = Schema.Struct({
    ...optional,
    notificationIDList,
    name: Schema.optional(Name),
    type: Schema.optional(NotBlank),
});

export type NewMonitor = (typeof NewMonitor)["Type"];
export type MonitorEdit = (typeof MonitorEdit)["Type"];
export type MonitorFields = NewMonitor | MonitorEdit;

/** What an event with a monitor takes as its argument. The names and values are checked by the functions below. */
export const SentMonitor = Schema.Record(Schema.String, Schema.Unknown);
type Sent = (typeof SentMonitor)["Type"];

const knownNames = new Set([...EDITABLE_FIELDS, ...READ_ONLY_FIELDS, "notificationIDList"]);

/** The field for every other name that the database code knows, so that the error can say what to send. */
const fieldsByOtherName = new Map(
    Object.entries(monitorPropertyColumns).flatMap(([property, column]) => {
        const field = [property, column].find((name) => knownNames.has(name));
        return field === undefined ? [] : [property, column].map((name) => [name, field] as const);
    })
);

function describeUnknownName(name: string) {
    if (name === "accepted_statuscodes_json") {
        return "accepted_statuscodes_json is not accepted, send a list as accepted_statuscodes";
    }
    const field = fieldsByOtherName.get(name);
    return field === undefined
        ? `${name} is not a field of a monitor`
        : `${name} is not accepted, send ${field} instead`;
}

const onOffFields = new Set(Object.entries(fields).flatMap(([name, schema]) => (schema === OnOff ? [name] : []))).add(
    "active"
);

function describeWrongValue(name: string, value: unknown) {
    if (name === "type") {
        return "type must not be empty";
    }
    if (value === null) {
        return `${name} must not be null`;
    }
    if (name === "name") {
        return typeof value === "object" ? "name must be text" : "name must not be empty";
    }
    if (onOffFields.has(name)) {
        return `${name} must be true or false`;
    }
    return name === "notificationIDList" ? `${name} must be an object` : `${name} must be text or a number`;
}

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/** Refuses a name or a value by the name of the field. Read-only fields are left out of the result. */
const decodeWith =
    <A>(schema: Schema.Decoder<A>) =>
    (sent: Sent) => {
        const unknownName = Object.keys(sent).find((name) => !knownNames.has(name));
        if (unknownName !== undefined) {
            return Effect.fail(new RequestRefused({ message: describeUnknownName(unknownName) }));
        }
        return Schema.decodeUnknownEffect(schema)(sent).pipe(
            Effect.mapError(({ issue }) => {
                const name = String(formatIssue(issue).issues[0]?.path?.[0]);
                return new RequestRefused({ message: describeWrongValue(name, sent[name]) });
            })
        );
    };

export const decodeNewMonitor = decodeWith(NewMonitor);
export const decodeMonitorEdit = decodeWith(MonitorEdit);
