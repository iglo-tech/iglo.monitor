import type { parse as Parse } from "tldts";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { gameDig4to5IdMap } from "@/db/schema/gamedig-v4-to-v5-map";
import { addColumnIfMissing, createIndexIfMissing, hasColumn, hasTable } from "@/db/schema/migration-helpers";
import rdapDnsData from "@/server/assets/rdap-dns.json" with { type: "json" };
import { Sqlite } from "@/server/services/sqlite";

const LINE_NOTIFY_TYPE_VARIANTS = new Set(["linenotify", "line-notify", "line_notify", "line notify", "line"]);

const coreIndexes: ReadonlyArray<{ name: string; table: string; sql: string }> = [
    {
        name: "domain_expiry_domain_unique",
        table: "domain_expiry",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "domain_expiry_domain_unique" ON "domain_expiry" ("domain")',
    },
    {
        name: "fk",
        table: "monitor_group",
        sql: 'CREATE INDEX IF NOT EXISTS "fk" ON "monitor_group" ("monitor_id", "group_id")',
    },
    {
        name: "good_index",
        table: "notification_sent_history",
        sql: 'CREATE INDEX IF NOT EXISTS "good_index" ON "notification_sent_history" ("type", "monitor_id", "days")',
    },
    {
        name: "heartbeat_important_index",
        table: "heartbeat",
        sql: 'CREATE INDEX IF NOT EXISTS "heartbeat_important_index" ON "heartbeat" ("important") WHERE important = 1',
    },
    {
        name: "heartbeat_monitor_id_index",
        table: "heartbeat",
        sql: 'CREATE INDEX IF NOT EXISTS "heartbeat_monitor_id_index" ON "heartbeat" ("monitor_id")',
    },
    {
        name: "maintenance_active_index",
        table: "maintenance",
        sql: 'CREATE INDEX IF NOT EXISTS "maintenance_active_index" ON "maintenance" ("active")',
    },
    {
        name: "maintenance_id_index2",
        table: "monitor_maintenance",
        sql: 'CREATE INDEX IF NOT EXISTS "maintenance_id_index2" ON "monitor_maintenance" ("maintenance_id")',
    },
    {
        name: "maintenance_user_id",
        table: "maintenance",
        sql: 'CREATE INDEX IF NOT EXISTS "maintenance_user_id" ON "maintenance" ("user_id")',
    },
    {
        name: "manual_active",
        table: "maintenance",
        sql: 'CREATE INDEX IF NOT EXISTS "manual_active" ON "maintenance" ("strategy", "active")',
    },
    {
        name: "monitor_id_index",
        table: "monitor_maintenance",
        sql: 'CREATE INDEX IF NOT EXISTS "monitor_id_index" ON "monitor_maintenance" ("monitor_id")',
    },
    {
        name: "monitor_important_time_index",
        table: "heartbeat",
        sql: 'CREATE INDEX IF NOT EXISTS "monitor_important_time_index" ON "heartbeat" ("monitor_id", "time") WHERE important = 1',
    },
    {
        name: "monitor_notification_index",
        table: "monitor_notification",
        sql: 'CREATE INDEX IF NOT EXISTS "monitor_notification_index" ON "monitor_notification" ("monitor_id", "notification_id")',
    },
    {
        name: "monitor_remote_browser_index",
        table: "monitor",
        sql: 'CREATE INDEX IF NOT EXISTS "monitor_remote_browser_index" ON "monitor" ("remote_browser")',
    },
    {
        name: "monitor_time_index",
        table: "heartbeat",
        sql: 'CREATE INDEX IF NOT EXISTS "monitor_time_index" ON "heartbeat" ("monitor_id", "time")',
    },
    {
        name: "notification_sent_history_type_monitor_id_days_unique",
        table: "notification_sent_history",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "notification_sent_history_type_monitor_id_days_unique" ON "notification_sent_history" ("type", "monitor_id", "days")',
    },
    {
        name: "proxy_user_id",
        table: "proxy",
        sql: 'CREATE INDEX IF NOT EXISTS "proxy_user_id" ON "proxy" ("user_id")',
    },
    {
        name: "setting_key_unique",
        table: "setting",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "setting_key_unique" ON "setting" ("key")',
    },
    {
        name: "stat_daily_monitor_id_timestamp_unique",
        table: "stat_daily",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "stat_daily_monitor_id_timestamp_unique" ON "stat_daily" ("monitor_id", "timestamp")',
    },
    {
        name: "stat_hourly_monitor_id_timestamp_unique",
        table: "stat_hourly",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "stat_hourly_monitor_id_timestamp_unique" ON "stat_hourly" ("monitor_id", "timestamp")',
    },
    {
        name: "stat_minutely_monitor_id_timestamp_unique",
        table: "stat_minutely",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "stat_minutely_monitor_id_timestamp_unique" ON "stat_minutely" ("monitor_id", "timestamp")',
    },
    {
        name: "status_page_cname_domain_unique",
        table: "status_page_cname",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "status_page_cname_domain_unique" ON "status_page_cname" ("domain")',
    },
    {
        name: "status_page_slug_unique",
        table: "status_page",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "status_page_slug_unique" ON "status_page" ("slug")',
    },
    {
        name: "user_username_unique",
        table: "user",
        sql: 'CREATE UNIQUE INDEX IF NOT EXISTS "user_username_unique" ON "user" ("username")',
    },
];

/** The monitor types that can watch the expiry of a domain, with the column that holds the domain. */
const domainColumns = new Map<unknown, "url" | "hostname" | "grpc_url">([
    ["http", "url"],
    ["keyword", "url"],
    ["json-query", "url"],
    ["real-browser", "url"],
    ["websocket-upgrade", "url"],
    ["port", "hostname"],
    ["ping", "hostname"],
    ["grpc-keyword", "grpc_url"],
    ["dns", "hostname"],
    ["smtp", "hostname"],
    ["snmp", "hostname"],
    ["gamedig", "hostname"],
    ["steam", "hostname"],
    ["mqtt", "hostname"],
    ["radius", "hostname"],
    ["tailscale-ping", "hostname"],
    ["sip-options", "hostname"],
]);

const monitorColumnUpgrades = {
    accepted_statuscodes_json: "TEXT NOT NULL DEFAULT '[\"200-299\"]'",
    auth_domain: "TEXT",
    auth_method: "TEXT",
    auth_workstation: "TEXT",
    bearer_token: "TEXT",
    body: "TEXT",
    cache_bust: "BOOLEAN NOT NULL DEFAULT 0",
    conditions: "TEXT NOT NULL DEFAULT '[]'",
    database_connection_string: "TEXT",
    database_query: "TEXT",
    description: "TEXT",
    dns_last_result: "TEXT",
    dns_resolve_server: "TEXT",
    dns_resolve_type: "TEXT",
    docker_container: "TEXT",
    docker_host: "INTEGER",
    domain_expiry_notification: "BOOLEAN DEFAULT 0",
    expected_tls_alert: "TEXT",
    expected_value: "TEXT",
    expiry_notification: "BOOLEAN DEFAULT 1",
    gamedig_given_port_only: "BOOLEAN NOT NULL DEFAULT 1",
    gamedig_token: "TEXT",
    game: "TEXT",
    grpc_body: "TEXT",
    grpc_enable_tls: "BOOLEAN NOT NULL DEFAULT 0",
    grpc_metadata: "TEXT",
    grpc_method: "TEXT",
    grpc_protobuf: "TEXT",
    grpc_service_name: "TEXT",
    grpc_url: "TEXT",
    headers: "TEXT",
    http_body_encoding: "TEXT",
    ignore_tls: "BOOLEAN NOT NULL DEFAULT 0",
    invert_keyword: "BOOLEAN NOT NULL DEFAULT 0",
    ip_family: "TEXT",
    json_path: "TEXT",
    json_path_operator: "TEXT",
    kafka_producer_allow_auto_topic_creation: "BOOLEAN NOT NULL DEFAULT 0",
    kafka_producer_brokers: "TEXT",
    kafka_producer_message: "TEXT",
    kafka_producer_sasl_options: "TEXT",
    kafka_producer_ssl: "BOOLEAN NOT NULL DEFAULT 0",
    kafka_producer_topic: "TEXT",
    location: "TEXT",
    manual_status: "INTEGER",
    maxredirects: "INTEGER NOT NULL DEFAULT 10",
    method: "TEXT NOT NULL DEFAULT 'GET'",
    mqtt_check_type: "TEXT NOT NULL DEFAULT 'keyword'",
    mqtt_password: "TEXT",
    mqtt_success_message: "TEXT",
    mqtt_topic: "TEXT",
    mqtt_username: "TEXT",
    mqtt_websocket_path: "TEXT",
    oauth_audience: "TEXT",
    oauth_auth_method: "TEXT",
    oauth_client_id: "TEXT",
    oauth_client_secret: "TEXT",
    oauth_scopes: "TEXT",
    oauth_token_url: "TEXT",
    packet_size: "INTEGER NOT NULL DEFAULT 56",
    parent: "INTEGER",
    ping_count: "INTEGER NOT NULL DEFAULT 1",
    ping_numeric: "BOOLEAN NOT NULL DEFAULT 1",
    ping_per_request_timeout: "INTEGER NOT NULL DEFAULT 2",
    protocol: "TEXT",
    proxy_id: "INTEGER",
    push_token: "TEXT",
    rabbitmq_nodes: "TEXT",
    rabbitmq_password: "TEXT",
    rabbitmq_username: "TEXT",
    radius_called_station_id: "TEXT",
    radius_calling_station_id: "TEXT",
    radius_password: "TEXT",
    radius_secret: "TEXT",
    radius_username: "TEXT",
    remote_browser: "INTEGER",
    resend_interval: "INTEGER NOT NULL DEFAULT 0",
    response_max_length: "INTEGER NOT NULL DEFAULT 1024",
    retry_interval: "INTEGER NOT NULL DEFAULT 0",
    retry_only_on_status_code_failure: "BOOLEAN NOT NULL DEFAULT 0",
    save_error_response: "BOOLEAN NOT NULL DEFAULT 1",
    save_response: "BOOLEAN NOT NULL DEFAULT 0",
    screenshot_delay: "INTEGER NOT NULL DEFAULT 0",
    smtp_security: "TEXT",
    snmp_oid: "TEXT",
    snmp_v3_username: "TEXT",
    snmp_version: "TEXT DEFAULT '2c'",
    subtype: "TEXT",
    system_service_name: "TEXT",
    timeout: "REAL NOT NULL DEFAULT 0",
    tls_ca: "TEXT",
    tls_cert: "TEXT",
    tls_key: "TEXT",
    upside_down: "BOOLEAN NOT NULL DEFAULT 0",
    ws_ignore_sec_websocket_accept_header: "BOOLEAN NOT NULL DEFAULT 0",
    ws_subprotocol: "TEXT NOT NULL DEFAULT ''",
};

const supportedTlds = () => new Set(rdapDnsData.services.flatMap(([tlds]) => tlds));

function hasRdapSupport(target: unknown, supported: ReadonlySet<string>, parse: typeof Parse) {
    if (!target || typeof target !== "string") {
        return false;
    }
    const { publicSuffix, isIcann } = parse(target);
    const rootTld = publicSuffix?.split(".").pop();
    return Boolean(isIcann) && rootTld !== undefined && supported.has(rootTld);
}

const coreTables = [
    'CREATE TABLE IF NOT EXISTS "docker_host" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "user_id" INTEGER NOT NULL, "docker_daemon" TEXT, "docker_type" TEXT, "name" TEXT)',
    'CREATE TABLE IF NOT EXISTS "group" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT NOT NULL, "created_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "public" BOOLEAN NOT NULL DEFAULT 0, "active" BOOLEAN NOT NULL DEFAULT 1, "weight" INTEGER NOT NULL DEFAULT 1000, "status_page_id" INTEGER)',
    'CREATE TABLE IF NOT EXISTS "incident" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "title" TEXT NOT NULL, "content" TEXT NOT NULL, "style" TEXT NOT NULL DEFAULT \'warning\', "created_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "last_updated_date" DATETIME, "pin" BOOLEAN NOT NULL DEFAULT 1, "active" BOOLEAN NOT NULL DEFAULT 1, "status_page_id" INTEGER)',
    'CREATE TABLE IF NOT EXISTS "maintenance" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "title" TEXT NOT NULL, "description" TEXT NOT NULL, "user_id" INTEGER, "active" BOOLEAN NOT NULL DEFAULT 1, "strategy" TEXT NOT NULL DEFAULT \'single\', "start_date" DATETIME, "end_date" DATETIME, "start_time" TIME, "end_time" TIME, "weekdays" TEXT DEFAULT \'[]\', "days_of_month" TEXT DEFAULT \'[]\', "interval_day" INTEGER, "cron" TEXT, "timezone" TEXT, "duration" INTEGER, "last_start_date" DATETIME)',
    'CREATE TABLE IF NOT EXISTS "maintenance_status_page" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "status_page_id" INTEGER NOT NULL, "maintenance_id" INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS "monitor_group" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "group_id" INTEGER NOT NULL, "weight" INTEGER NOT NULL DEFAULT 1000, "send_url" BOOLEAN NOT NULL DEFAULT 0, "custom_url" TEXT)',
    'CREATE TABLE IF NOT EXISTS "monitor_maintenance" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "maintenance_id" INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS "tag" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT NOT NULL, "color" TEXT NOT NULL, "created_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)',
    'CREATE TABLE IF NOT EXISTS "monitor_tag" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "tag_id" INTEGER NOT NULL, "value" TEXT)',
    'CREATE TABLE IF NOT EXISTS "notification_sent_history" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "type" TEXT NOT NULL, "monitor_id" INTEGER NOT NULL, "days" INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS "status_page_cname" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "status_page_id" INTEGER, "domain" TEXT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS "api_key" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "key" TEXT NOT NULL, "name" TEXT NOT NULL, "user_id" INTEGER NOT NULL, "created_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "active" BOOLEAN NOT NULL DEFAULT 1, "expires" DATETIME)',
    'CREATE TABLE IF NOT EXISTS "remote_browser" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "name" TEXT NOT NULL, "url" TEXT NOT NULL, "user_id" INTEGER)',
    'CREATE TABLE IF NOT EXISTS "monitor_tls_info" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "info_json" TEXT)',
    'CREATE TABLE IF NOT EXISTS "proxy" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "user_id" INTEGER NOT NULL, "protocol" TEXT NOT NULL, "host" TEXT NOT NULL, "port" INTEGER, "auth" BOOLEAN NOT NULL, "username" TEXT, "password" TEXT, "active" BOOLEAN NOT NULL DEFAULT 1, "default" BOOLEAN NOT NULL DEFAULT 0, "created_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)',
    'CREATE TABLE IF NOT EXISTS "domain_expiry" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "last_check" DATETIME, "domain" TEXT NOT NULL, "expiry" DATETIME, "last_expiry_notification_sent" INTEGER DEFAULT NULL)',
    'CREATE TABLE IF NOT EXISTS "stat_minutely" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "timestamp" INTEGER NOT NULL, "ping" REAL NOT NULL, "up" INTEGER NOT NULL, "down" INTEGER NOT NULL, "ping_min" REAL NOT NULL DEFAULT 0, "ping_max" REAL NOT NULL DEFAULT 0, "extras" TEXT DEFAULT NULL)',
    'CREATE TABLE IF NOT EXISTS "stat_hourly" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "timestamp" INTEGER NOT NULL, "ping" REAL NOT NULL, "ping_min" REAL NOT NULL DEFAULT 0, "ping_max" REAL NOT NULL DEFAULT 0, "up" INTEGER NOT NULL, "down" INTEGER NOT NULL, "extras" TEXT DEFAULT NULL)',
    'CREATE TABLE IF NOT EXISTS "stat_daily" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "monitor_id" INTEGER NOT NULL, "timestamp" INTEGER NOT NULL, "ping" REAL NOT NULL, "up" INTEGER NOT NULL, "down" INTEGER NOT NULL, "ping_min" REAL NOT NULL DEFAULT 0, "ping_max" REAL NOT NULL DEFAULT 0, "extras" TEXT DEFAULT NULL)',
    'CREATE TABLE IF NOT EXISTS "status_page" ("id" INTEGER PRIMARY KEY AUTOINCREMENT, "slug" TEXT NOT NULL, "title" TEXT NOT NULL, "description" TEXT, "icon" TEXT NOT NULL, "theme" TEXT NOT NULL, "published" BOOLEAN NOT NULL DEFAULT 1, "search_engine_index" BOOLEAN NOT NULL DEFAULT 1, "show_tags" BOOLEAN NOT NULL DEFAULT 0, "password" TEXT, "created_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "modified_date" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "footer_text" TEXT, "custom_css" TEXT, "show_powered_by" BOOLEAN NOT NULL DEFAULT 1)',
];

const ensureCoreTables = Effect.gen(function* () {
    const sqlite = yield* Sqlite;
    yield* Effect.forEach(coreTables, (statement) => sqlite.exec(statement), { discard: true });
});

const ensureMonitorColumns = Effect.gen(function* () {
    if (!(yield* hasTable("monitor"))) {
        return;
    }

    for (const [column, type] of Object.entries(monitorColumnUpgrades)) {
        yield* addColumnIfMissing("monitor", column, type);
    }
});

const ensureStatusPageColumns = Effect.gen(function* () {
    if (!(yield* hasTable("status_page"))) {
        return;
    }

    yield* addColumnIfMissing("status_page", "analytics_id", "TEXT");
    yield* addColumnIfMissing("status_page", "analytics_script_url", "TEXT");
    yield* addColumnIfMissing("status_page", "analytics_type", "TEXT");
    yield* addColumnIfMissing("status_page", "auto_refresh_interval", "INTEGER");
    yield* addColumnIfMissing("status_page", "show_certificate_expiry", "BOOLEAN NOT NULL DEFAULT 0");
    yield* addColumnIfMissing("status_page", "show_only_last_heartbeat", "BOOLEAN NOT NULL DEFAULT 0");
    yield* addColumnIfMissing("status_page", "rss_title", "TEXT");

    const sqlite = yield* Sqlite;
    // Upgrade 002 drops this table, so the legacy columns are copied forward but not removed.
    if (yield* hasColumn("status_page", "google_analytics_tag_id")) {
        yield* sqlite.exec(
            "UPDATE status_page SET analytics_id = google_analytics_tag_id WHERE analytics_id IS NULL AND google_analytics_tag_id IS NOT NULL"
        );
        yield* sqlite.exec(
            "UPDATE status_page SET analytics_type = 'google' WHERE analytics_type IS NULL AND analytics_id IS NOT NULL"
        );
    }

    if (yield* hasColumn("status_page", "autoRefreshInterval")) {
        yield* sqlite.exec(
            "UPDATE status_page SET auto_refresh_interval = autoRefreshInterval WHERE auto_refresh_interval IS NULL AND autoRefreshInterval IS NOT NULL"
        );
    }

    yield* sqlite.exec("UPDATE status_page SET auto_refresh_interval = 300 WHERE auto_refresh_interval IS NULL");
});

const ensureUserColumns = Effect.gen(function* () {
    if (!(yield* hasTable("user"))) {
        return;
    }

    yield* addColumnIfMissing("user", "twofa_secret", "TEXT");
    yield* addColumnIfMissing("user", "twofa_status", "INTEGER NOT NULL DEFAULT 0");
    yield* addColumnIfMissing("user", "twofa_last_token", "TEXT");
});

const ensureIncidentColumns = Effect.gen(function* () {
    if (!(yield* hasTable("incident"))) {
        return;
    }

    yield* addColumnIfMissing("incident", "pin", "BOOLEAN NOT NULL DEFAULT 1");
    yield* addColumnIfMissing("incident", "active", "BOOLEAN NOT NULL DEFAULT 1");
});

const ensureCoreIndexes = Effect.gen(function* () {
    for (const { name, table, sql } of coreIndexes) {
        if (yield* hasTable(table)) {
            yield* createIndexIfMissing(sql, name);
        }
    }
});

export const upgrade001UpstreamBaselineSchema = Effect.gen(function* () {
    yield* ensureCoreTables;
    yield* ensureUserColumns;
    yield* ensureMonitorColumns;
    yield* ensureStatusPageColumns;
    yield* ensureIncidentColumns;
    yield* ensureCoreIndexes;
});

// The columns of an imported database can hold anything, and one bad row must not stop the upgrade.
const GameRow = Schema.Struct({ id: Schema.Unknown, game: Schema.Unknown });
const NotificationRow = Schema.Struct({ id: Schema.Unknown, name: Schema.Unknown, config: Schema.Unknown });
const DomainRow = Schema.Struct({
    id: Schema.Unknown,
    type: Schema.Unknown,
    url: Schema.Unknown,
    hostname: Schema.Unknown,
    grpc_url: Schema.Unknown,
});

const migrateGameDigIds = Effect.gen(function* () {
    if (!(yield* hasTable("monitor"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    const renamed = new Map<unknown, string>(Object.entries(gameDig4to5IdMap));
    const monitors = yield* sqlite.getAll(GameRow, "SELECT id, game FROM monitor WHERE type = ? AND game IS NOT NULL", [
        "gamedig",
    ]);

    for (const { id, game } of monitors) {
        const newGame = renamed.get(game);
        if (newGame) {
            yield* sqlite.exec("UPDATE monitor SET game = ? WHERE id = ?", [newGame, id]);
        }
    }
});

const migrateSnmpJsonPathOperator = Effect.gen(function* () {
    if (!(yield* hasTable("monitor"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    yield* sqlite.exec("UPDATE monitor SET json_path_operator = ? WHERE json_path_operator IS NULL", ["=="]);
});

const migrateStatusPageAnalytics = Effect.gen(function* () {
    if (!(yield* hasTable("status_page"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    yield* sqlite.exec(
        "UPDATE status_page SET analytics_type = 'google' WHERE analytics_type IS NULL AND analytics_id IS NOT NULL"
    );
});

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const isLineNotify = Effect.fnUntraced(function* ({ name, config }: typeof NotificationRow.Type) {
    const parsed: unknown = yield* Effect.orElseSucceed(decodeJson(config), () => null);
    if (Predicate.isObject(parsed)) {
        const type = "type" in parsed && typeof parsed.type === "string" ? parsed.type.toLowerCase().trim() : "";
        if (
            LINE_NOTIFY_TYPE_VARIANTS.has(type) ||
            ("lineNotifyAccessToken" in parsed && parsed.lineNotifyAccessToken) ||
            ("line_notify_access_token" in parsed && parsed.line_notify_access_token)
        ) {
            return true;
        }
    }
    return typeof name === "string" && /line\s*notify/i.test(name);
});

const removeLineNotifyNotifications = Effect.gen(function* () {
    if (!(yield* hasTable("notification"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    const notifications = yield* sqlite.getAll(NotificationRow, "SELECT id, name, config FROM notification");
    const lineNotify = yield* Effect.filter(notifications, isLineNotify);
    if (lineNotify.length === 0) {
        return;
    }

    const ids = lineNotify.map(({ id }) => id);
    const placeholders = ids.map(() => "?").join(", ");
    if (yield* hasTable("monitor_notification")) {
        yield* sqlite.exec(`DELETE FROM monitor_notification WHERE notification_id IN (${placeholders})`, ids);
    }
    yield* sqlite.exec(`DELETE FROM notification WHERE id IN (${placeholders})`, ids);
});

const disableUnsupportedDomainExpiryNotifications = Effect.fnUntraced(function* (parse: typeof Parse) {
    if (!(yield* hasTable("monitor"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    const monitors = yield* sqlite.getAll(
        DomainRow,
        "SELECT id, type, url, hostname, grpc_url FROM monitor WHERE domain_expiry_notification = 1"
    );
    const supported = supportedTlds();
    const ids = monitors
        .filter((monitor) => {
            const column = domainColumns.get(monitor.type);
            return !column || !hasRdapSupport(monitor[column], supported, parse);
        })
        .map(({ id }) => id);

    if (ids.length > 0) {
        yield* sqlite.exec(
            `UPDATE monitor SET domain_expiry_notification = 0 WHERE id IN (${ids.map(() => "?").join(", ")})`,
            ids
        );
    }
});

/** Loads the domain parser before the transaction starts. Only this upgrade needs it. */
export const upgrade001UpstreamBaselineData = Effect.map(
    Effect.promise(() => import("tldts")),
    ({ parse }) =>
        Effect.gen(function* () {
            yield* migrateStatusPageAnalytics;
            yield* migrateGameDigIds;
            yield* migrateSnmpJsonPathOperator;
            yield* removeLineNotifyNotifications;
            yield* disableUnsupportedDomainExpiryNotifications(parse);
        })
);
