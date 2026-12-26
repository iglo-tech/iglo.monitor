/**
 * What the page and the server send each other, as types only.
 *
 * The server's types are checked against these, so a field that is missing, extra or renamed on one side does not
 * compile. The server gives the columns of its database no type, because an imported database can hold anything in them.
 * Only for these the types here say less than the server's: they have what iglo.monitor stores, because the page cannot do
 * anything useful with another value.
 */

/** SQLite treats "5" and 5 as the same ID. `null` is the ID of nothing. */
export type ID = number | string | null;

/** SQLite stores a boolean as a number. */
type Flag = boolean | 0 | 1;

export type Json = string | number | boolean | null | Array<Json> | { [name: string]: Json };

type None = Record<never, never>;

export interface Message {
    msg: string;
    /** Whether the message is a key of the translations. */
    msgi18n: boolean;
}

export interface Refusal {
    ok: false;
    msg: string;
    msgi18n?: boolean;
}

export interface Tag {
    id: number;
    name: string;
    color: string;
}

/** A tag on a monitor. The same tag can be there several times, with different values. */
export interface MonitorTag {
    tag_id: number;
    monitor_id: number;
    value: string | null;
    name: string;
    color: string;
}

/** A new heartbeat lacks what the check did not give. Later, in a list, it has the defaults of the table. */
export interface Heartbeat {
    monitorID: number;
    status: number;
    time: string;
    /** A real browser monitor gives the HTTP status as a number. */
    msg?: string | number | null;
    ping?: number | null;
    important: boolean | number;
    duration?: number;
    retries?: number;
    response?: string | null;
}

/** A heartbeat as its table has it. */
export interface HeartbeatRow {
    id: number;
    important: Flag;
    monitor_id: number;
    status: number;
    msg: string | null;
    time: string;
    ping: number | null;
    duration: number;
    down_count: number;
    end_time: string | null;
    retries: number;
    response: string | null;
}

export interface ChartPoint {
    timestamp: number;
    up: number;
    down: number;
    avgPing: number;
    minPing: number;
    maxPing: number;
}

/** The secret settings of a monitor. Only its owner gets them. */
interface SecretSettings {
    headers?: string | null;
    body?: string | null;
    grpcBody?: string;
    grpcMetadata?: string;
    basic_auth_user?: string | null;
    basic_auth_pass?: string | null;
    oauth_client_id?: string | null;
    oauth_client_secret?: string | null;
    oauth_token_url?: string | null;
    oauth_scopes?: string | null;
    oauth_audience?: string | null;
    oauth_auth_method?: string | null;
    bearer_token?: string | null;
    gamedigToken?: string;
    pushToken?: string;
    databaseConnectionString?: string;
    radiusUsername?: string;
    radiusPassword?: string;
    radiusSecret?: string;
    snmpV3Username?: string;
    mqttUsername?: string;
    mqttPassword?: string;
    mqttWebsocketPath?: string;
    authWorkstation?: string;
    authDomain?: string;
    tlsCa?: string;
    tlsCert?: string;
    tlsKey?: string;
    rabbitmqUsername?: string;
    rabbitmqPassword?: string;
    kafkaProducerSaslOptions?: Json;
}

export interface Monitor extends SecretSettings {
    id: number;
    name: string;
    description: string | null;
    /** The names of its groups and its own. */
    path: Array<string>;
    pathName: string;
    parent: number | null;
    childrenIDs: Array<number>;
    url: string | null;
    wsIgnoreSecWebsocketAcceptHeader: boolean;
    wsSubprotocol?: string;
    method: string;
    hostname: string | null;
    port: number | null;
    location: string | null;
    protocol: string | null;
    maxretries: number;
    weight: number | null;
    active: boolean;
    /** A group above it is paused. */
    forceInactive: boolean;
    type: string;
    subtype: string | null;
    timeout: number | null;
    interval: number;
    retryInterval?: number;
    retryOnlyOnStatusCodeFailure: boolean;
    keyword: string | null;
    invertKeyword: boolean;
    expiryNotification: boolean;
    domainExpiryNotification: boolean;
    ignoreTls: boolean;
    upsideDown: boolean;
    packetSize?: number;
    maxredirects: number;
    accepted_statuscodes: Array<string> | null;
    dns_resolve_type: string | null;
    dns_resolve_server: string | null;
    dns_last_result: string | null;
    docker_container: string | null;
    docker_host: number | null;
    proxyId: number | null;
    /** The IDs of its notifications. The value is always true. */
    notificationIDList: Record<string, boolean>;
    tags: Array<MonitorTag>;
    maintenance: boolean;
    mqttTopic?: string;
    mqttSuccessMessage?: string;
    mqttCheckType?: string;
    databaseQuery?: string;
    authMethod?: string;
    grpcUrl?: string;
    grpcProtobuf?: string;
    grpcMethod?: string;
    grpcServiceName?: string;
    grpcEnableTls: boolean;
    radiusCalledStationId?: string;
    radiusCallingStationId?: string;
    game: string | null;
    gamedigGivenPortOnly: boolean;
    httpBodyEncoding?: string;
    jsonPath?: string;
    expectedValue?: string;
    system_service_name: string | null;
    kafkaProducerTopic?: string;
    kafkaProducerBrokers: Array<string> | null;
    kafkaProducerSsl: boolean;
    kafkaProducerAllowAutoTopicCreation: boolean;
    kafkaProducerMessage?: string;
    screenshot_delay: number | null;
    cacheBust: boolean;
    remote_browser: number | null;
    snmpOid?: string;
    jsonPathOperator?: string;
    snmpVersion?: string;
    smtpSecurity?: string;
    rabbitmqNodes: Array<string> | null;
    conditions: Array<Json> | null;
    /** The settings whose stored text is damaged. They come as `null`. */
    unreadableSettings?: Array<
        "accepted_statuscodes" | "conditions" | "kafkaProducerBrokers" | "kafkaProducerSaslOptions" | "rabbitmqNodes"
    >;
    ipFamily?: string;
    expectedTlsAlert: string | null;
    ping_numeric: boolean;
    ping_count: number | null;
    ping_per_request_timeout: number | null;
    saveResponse: boolean;
    saveErrorResponse: boolean;
    responseMaxLength: number;
    includeSensitiveData: boolean;
}

/** A maintenance without a pattern has its dates here as they are stored. */
interface Timeslot {
    startDate?: string | number | null;
    endDate?: string | number | null;
}

export interface Maintenance {
    id: number;
    title: string;
    description: string;
    strategy: string;
    intervalDay: number;
    active: boolean;
    /** An imported date can be a number. */
    dateRange: Array<string | number | null>;
    timeRange: Array<{ hours: number; minutes: number } | null>;
    weekdays: Array<number>;
    /** The last days of a month are texts, such as "lastDay1". */
    daysOfMonth: Array<number | string>;
    timeslotList: Array<Timeslot>;
    cron?: string | null;
    /** Only a schedule that repeats has these two. */
    duration?: number | null;
    durationMinutes: number | null;
    timezone: string;
    timezoneOption?: string | null;
    timezoneOffset: string;
    status: string;
    /** Why its schedule could not be started. */
    startError?: string;
}

export interface NotificationEntry {
    id: number;
    name: string;
    user_id: number;
    /** The settings of the provider as JSON text. */
    config: string;
    active: boolean;
    is_default: Flag;
    isDefault: boolean;
}

export interface Proxy {
    id: number;
    user_id: number;
    protocol: string;
    host: string;
    port: number;
    auth: Flag;
    username: string | null;
    password: string | null;
    active: Flag;
    default: Flag;
    created_date: string;
}

export interface ApiKey {
    id: number;
    name: string;
    userID: number;
    createdDate: string;
    active: Flag;
    expires: string | null;
    status: "active" | "expired" | "inactive";
}

export interface DockerHost {
    id: number;
    userID: number;
    dockerDaemon: string;
    dockerType: string;
    name: string;
}

export interface RemoteBrowser {
    id: number;
    url: string;
    name: string;
}

export interface MonitorType {
    supportsConditions: boolean;
    conditionVariables: Array<{ id: string; operators: Array<{ id: string; caption: string }> }>;
}

export interface ServerInfo {
    primaryBaseURL: string | null;
    serverTimezone: string;
    serverTimezoneOffset: string;
    isServerTimezoneFromEnvironment: boolean;
    version: string;
    latestVersion: string | null;
    isContainer: boolean;
    dbType: "sqlite";
    runtime: { name: string; version: string; platform: NodeJS.Platform; arch: NodeJS.Architecture };
}

interface Game {
    keys: Array<string>;
    pretty: string;
    options?: Record<string, string | number | boolean>;
    extra: Record<string, string | number | boolean>;
}

/** The fields of a monitor, which the server checks one by one. */
interface Fields {
    [name: string]: Json | undefined;
}

/** The fields of a form, which the server checks. */
type Form = object;
type Added = Message & { id: number };
type StoredMonitor = Message & { monitorID: number };
type StoredMaintenance = Message & { maintenanceID: number };

interface Request {
    args: ReadonlyArray<unknown>;
    /** What the reply has besides `ok` if the event was carried out. `undefined` is no reply. A boolean is all of it. */
    reply: unknown;
    /** The reply to a refused event, if it is not a `Refusal`. */
    refusal?: unknown;
}

interface Notice<Args extends ReadonlyArray<unknown>> {
    args: Args;
    reply: undefined;
    refusal: never;
}

type Defined<Events extends Record<keyof Events, Request>> = Events;

/** The events that the page sends. */
export type Requests = Defined<{
    add: { args: [Fields]; reply: StoredMonitor };
    addAPIKey: { args: [Form]; reply: Message & { key: string; keyID: number } };
    addDockerHost: { args: [Form, ID]; reply: Added };
    addMaintenance: { args: [Form, relations?: Form | null]; reply: StoredMaintenance };
    addMonitorMaintenance: { args: [ID, monitors: ReadonlyArray<unknown>]; reply: Message };
    addMonitorTag: { args: [tagID: ID, monitorID: ID, value: string | null]; reply: Message };
    addNotification: { args: [Form, ID]; reply: Added };
    addProxy: { args: [Form, ID]; reply: Added };
    addRemoteBrowser: { args: [Form, ID]; reply: Added };
    addTag: { args: [Form]; reply: { tag: Tag } };
    changePassword: {
        args: [{ currentPassword?: string; newPassword?: string }];
        /** Without a login, as with authentication turned off, there is no new token. */
        reply: Message & { token?: string };
        refusal: Refusal & { msgi18n: boolean };
    };
    checkApprise: { args: []; reply: boolean; refusal: false };
    checkDomain: {
        args: [{ type?: unknown; url?: unknown; hostname?: unknown; grpcUrl?: unknown }];
        reply: { domain: string | null; tld?: string };
        /** `meta` has the values for the translation. */
        refusal: Refusal & { msgi18n: boolean; meta: { domain?: string; publicSuffix?: string | null } };
    };
    clearEvents: { args: [ID]; reply: None };
    clearHeartbeats: { args: [number | string]; reply: None };
    clearStatistics: { args: []; reply: None };
    cloudflared_join: Notice<[]>;
    cloudflared_leave: Notice<[]>;
    cloudflared_removeToken: Notice<[]>;
    cloudflared_start: Notice<[token?: unknown]>;
    /** Only a refusal is answered. */
    cloudflared_stop: { args: [password: string]; reply: undefined };
    deleteAPIKey: { args: [ID]; reply: Message };
    deleteDockerHost: { args: [ID]; reply: Message };
    deleteMaintenance: { args: [ID]; reply: Message };
    deleteMonitor: { args: [number | string, deleteChildren?: boolean]; reply: Message };
    deleteMonitorTag: { args: [tagID: ID, monitorID: ID, value: string | null]; reply: Message };
    deleteNotification: { args: [ID]; reply: Message };
    deleteProxy: { args: [ID]; reply: Message };
    deleteRemoteBrowser: { args: [ID]; reply: Message };
    deleteTag: { args: [ID]; reply: Message };
    disable2FA: { args: [password: string]; reply: Message };
    disableAPIKey: { args: [ID]; reply: Message };
    disconnectOtherSocketClients: Notice<[]>;
    editMaintenance: { args: [Form, relations?: Form | null]; reply: StoredMaintenance };
    editMonitor: { args: [Fields]; reply: StoredMonitor };
    editMonitorTag: { args: [tagID: ID, monitorID: ID, value: string | null]; reply: Message };
    editTag: { args: [Form]; reply: Message & { tag: Tag } };
    enableAPIKey: { args: [ID]; reply: Message };
    getAPIKeyList: { args: []; reply: None };
    getDatabaseSize: { args: []; reply: { size: number } };
    getGameList: { args: []; reply: { gameList: Array<Game> } };
    getMaintenance: { args: [ID]; reply: { maintenance: Maintenance } };
    getMaintenanceList: { args: []; reply: None };
    getMonitor: { args: [ID]; reply: { monitor: Monitor } };
    getMonitorBeats: { args: [ID, hours: number | string]; reply: { data: Array<HeartbeatRow> } };
    getMonitorChartData: { args: [ID, hours: number | string]; reply: { data: Array<ChartPoint> } };
    getMonitorList: { args: []; reply: None };
    getMonitorMaintenance: { args: [ID]; reply: { monitors: Array<{ id: number }> } };
    getMonitorScreenshot: { args: [ID]; reply: { image: string }; refusal: { ok: false } };
    getPushExample: { args: [type: string]; reply: { content: string } };
    getPushExampleList: { args: []; reply: { list: Array<string> } };
    getSettings: { args: []; reply: { data: Record<string, Json> } };
    getTags: { args: []; reply: { tags: Array<Tag> } };
    getWebpushVapidPublicKey: { args: []; reply: { msg: string } };
    initServerTimezone: Notice<[timezone: string]>;
    login: {
        args: [{ username: string; password: string; token?: string }];
        /** With `tokenRequired`, the server asks for the 2FA token and has not logged in anybody. */
        reply: { token: string };
        refusal: Refusal | { ok?: undefined; tokenRequired: true };
    };
    loginByToken: { args: [token: string]; reply: None; refusal: { ok: false; msg?: string; msgi18n?: boolean } };
    logout: { args: []; reply: undefined; refusal: never };
    monitorImportantHeartbeatListCount: { args: [ID]; reply: { count: number } };
    monitorImportantHeartbeatListPaged: {
        args: [ID, offset: number, count: number];
        reply: { data: Array<Heartbeat> };
    };
    needSetup: { args: []; reply: boolean; refusal: never };
    pauseMaintenance: { args: [ID]; reply: Message };
    pauseMonitor: { args: [number | string]; reply: Message };
    prepare2FA: { args: [password: string]; reply: { uri: string } };
    resumeMaintenance: { args: [ID]; reply: Message };
    resumeMonitor: { args: [number | string]; reply: Message };
    save2FA: { args: [password: string]; reply: Message };
    setSettings: { args: [Form, password: unknown]; reply: Message };
    setup: {
        args: [username: string, password: string];
        reply: Message;
        refusal: Refusal & { msgi18n: boolean };
    };
    shrinkDatabase: { args: []; reply: None };
    /** `null` lets the server look for the program. */
    testChrome: { args: [path: string | null]; reply: { msg: { key: string; values: Array<string> } } };
    testDockerHost: { args: [Form]; reply: { msg: string } };
    testNotification: { args: [Form]; reply: { msg: string } };
    testRemoteBrowser: { args: [Form]; reply: { msg: string } };
    twoFAStatus: { args: []; reply: { status: boolean } };
    /** The form sends `null` if the token was not filled in. */
    verifyToken: { args: [token: string | null, password: string]; reply: { valid: boolean } };
}>;

/** The events that the server sends, with their data. */
export interface ServerEvents {
    apiKeyList: [Array<ApiKey>];
    autoLogin: [];
    avgPing: [monitorID: number | string, ping: number | null];
    /** The certificate as JSON text. */
    certInfo: [monitorID: number | string, certificate: string];
    cloudflared_errorMessage: [string];
    cloudflared_installed: [boolean];
    cloudflared_message: [string];
    /** `null` until the server knows it. */
    cloudflared_running: [boolean | null];
    cloudflared_token: [string | null];
    deleteMonitorFromList: [monitorID: number];
    dockerHostList: [Array<DockerHost>];
    /** The date comes as text, because JSON has no dates. */
    domainInfo: [monitorID: number | string, daysRemaining: number, expiresOn: string];
    heartbeat: [Heartbeat];
    heartbeatList: [monitorID: number | string, Array<Heartbeat>, overwrite: boolean];
    info: [ServerInfo];
    initServerTimezone: [];
    loginRequired: [];
    maintenanceList: [Record<string, Maintenance>];
    monitorList: [Record<string, Monitor>];
    monitorTypeList: [Record<string, MonitorType>];
    notificationList: [Array<NotificationEntry>];
    proxyList: [Array<Proxy>];
    refresh: [];
    remoteBrowserList: [Array<RemoteBrowser>];
    setup: [];
    updateMonitorIntoList: [Record<string, Monitor>];
    uptime: [monitorID: number | string, period: 24 | 720 | "1y", uptime: number];
}

export type RequestName = keyof Requests;
/** The events that every client may send, also without a login. */
export type OpenName = "login" | "loginByToken" | "logout" | "needSetup" | "setup";
/** The events that never get a reply. */
export type NoticeName = {
    [Name in RequestName]: Requests[Name] extends { reply: undefined; refusal: never } ? Name : never;
}[RequestName];
/** The events whose success is answered too. */
export type AnsweredName = {
    [Name in RequestName]: Requests[Name] extends { reply: undefined } ? never : Name;
}[RequestName];
export type ServerEventName = keyof ServerEvents;

export type RefusalOf<Name extends RequestName> = Requests[Name] extends { refusal: infer Refused } ? Refused : Refusal;

/** The whole reply to an event. */
export type Answer<Name extends RequestName> = Name extends RequestName
    ? Requests[Name]["reply"] extends object
        ? ({ ok: true } & Requests[Name]["reply"]) | RefusalOf<Name>
        : Requests[Name]["reply"] | RefusalOf<Name>
    : never;
