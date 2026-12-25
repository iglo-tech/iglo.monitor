import * as Effect from "effect/Effect";
import { RESPONSE_BODY_LENGTH_DEFAULT } from "@/constants";
import { normalizeBoolean } from "@/db/schema/column-metadata";
import type { SENSITIVE_SETTINGS } from "@/server/connection-error";
import { describeJsonSettings } from "@/server/monitor-json-settings";
import type { PlainMonitor, StoredMonitor, StoredValue } from "@/server/monitor-record";
import type { MonitorTree } from "@/server/monitor-tree";
import { MonitorRepository } from "@/server/repositories/monitors";
import type { MonitorTagEntry } from "@/server/repositories/monitors";

type MonitorRow = PlainMonitor | StoredMonitor;

/** What other tables say about monitors, by the ID of the monitor. */
interface MonitorRelations {
    readonly tree: MonitorTree;
    readonly notifications: ReadonlyMap<StoredValue, ReadonlyArray<{ readonly notification_id: StoredValue }>>;
    readonly tags: ReadonlyMap<StoredValue, ReadonlyArray<MonitorTagEntry>>;
    /** Those that a maintenance is linked to and open for. The monitors below them are maintained too. */
    readonly maintained: ReadonlySet<StoredValue>;
}

function byMonitor<Row extends { readonly monitor_id: StoredValue }>(rows: ReadonlyArray<Row>) {
    const grouped = new Map<StoredValue, Array<Row>>();
    for (const row of rows) {
        const others = grouped.get(row.monitor_id);
        if (others === undefined) {
            grouped.set(row.monitor_id, [row]);
        } else {
            others.push(row);
        }
    }
    return grouped;
}

/** Reads the relations of all these monitors at once, because a list can have hundreds. */
export const readRelations = Effect.fnUntraced(function* (
    monitorIDs: ReadonlyArray<number>,
    isMaintenanceOpen: (maintenanceID: number) => Promise<boolean>
) {
    const repository = yield* MonitorRepository;
    const { tree, notifications, tags, maintenances } = yield* repository.relations(monitorIDs);
    const open = yield* Effect.filter(new Set(maintenances.map(({ maintenance_id }) => maintenance_id)), (id) =>
        Effect.promise(() => isMaintenanceOpen(Number(id)))
    );
    const relations: MonitorRelations = {
        tree,
        notifications: byMonitor(notifications),
        tags: byMonitor(tags),
        maintained: new Set(
            maintenances
                .filter(({ maintenance_id }) => open.includes(maintenance_id))
                .map(({ monitor_id }) => monitor_id)
        ),
    };
    return relations;
});

/** Clients do not get these if they have no value. The others are `null` then. */
const present = <Value>(value: Value) => value ?? undefined;

const secretSettings = (monitor: MonitorRow) =>
    ({
        headers: monitor.headers,
        body: monitor.body,
        grpcBody: present(monitor.grpc_body),
        grpcMetadata: present(monitor.grpc_metadata),
        basic_auth_user: monitor.basic_auth_user,
        basic_auth_pass: monitor.basic_auth_pass,
        oauth_client_id: monitor.oauth_client_id,
        oauth_client_secret: monitor.oauth_client_secret,
        oauth_token_url: monitor.oauth_token_url,
        oauth_scopes: monitor.oauth_scopes,
        oauth_audience: monitor.oauth_audience,
        oauth_auth_method: monitor.oauth_auth_method,
        bearer_token: monitor.bearer_token,
        gamedigToken: present(monitor.gamedig_token),
        pushToken: present(monitor.push_token),
        databaseConnectionString: present(monitor.database_connection_string),
        radiusUsername: present(monitor.radius_username),
        radiusPassword: present(monitor.radius_password),
        radiusSecret: present(monitor.radius_secret),
        snmpV3Username: present(monitor.snmp_v3_username),
        mqttUsername: present(monitor.mqtt_username),
        mqttPassword: present(monitor.mqtt_password),
        mqttWebsocketPath: present(monitor.mqtt_websocket_path),
        authWorkstation: present(monitor.auth_workstation),
        authDomain: present(monitor.auth_domain),
        tlsCa: present(monitor.tls_ca),
        tlsCert: present(monitor.tls_cert),
        tlsKey: present(monitor.tls_key),
        rabbitmqUsername: present(monitor.rabbitmq_username),
        rabbitmqPassword: present(monitor.rabbitmq_password),
    }) satisfies Record<Exclude<keyof typeof SENSITIVE_SETTINGS, "kafkaProducerSaslOptions">, StoredValue | undefined>;

/** A monitor as clients and alerts get it. Only its owner may see the secret settings. */
export function monitorJson(monitor: MonitorRow, relations: MonitorRelations, includeSensitiveData: boolean) {
    const { id } = monitor;
    const { tree } = relations;
    const isRunnable = tree.isRunnable(id);
    const path = [...tree.groupNames(id), monitor.name];
    const { value: jsonSetting, ...unreadable } = describeJsonSettings({
        accepted_statuscodes_json: monitor.accepted_statuscodes_json,
        conditions: monitor.conditions,
        kafkaProducerBrokers: monitor.kafka_producer_brokers,
        kafkaProducerSaslOptions: monitor.kafka_producer_sasl_options,
        rabbitmqNodes: monitor.rabbitmq_nodes,
    });

    return {
        id,
        name: monitor.name,
        description: monitor.description,
        path,
        pathName: path.join(" / "),
        parent: tree.isInLoop(id) ? null : monitor.parent,
        childrenIDs: tree.descendantIDs(id),
        url: monitor.url,
        wsIgnoreSecWebsocketAcceptHeader: normalizeBoolean(monitor.ws_ignore_sec_websocket_accept_header),
        wsSubprotocol: present(monitor.ws_subprotocol),
        method: monitor.method,
        hostname: monitor.hostname,
        port: monitor.port,
        location: monitor.location,
        protocol: monitor.protocol,
        maxretries: monitor.maxretries,
        weight: monitor.weight,
        active: (monitor.active === 1 || monitor.active === true) && isRunnable,
        forceInactive: !isRunnable,
        type: monitor.type,
        subtype: monitor.subtype,
        timeout: monitor.timeout,
        interval: monitor.interval,
        retryInterval: present(monitor.retry_interval),
        retryOnlyOnStatusCodeFailure: normalizeBoolean(monitor.retry_only_on_status_code_failure),
        keyword: monitor.keyword,
        invertKeyword: normalizeBoolean(monitor.invert_keyword),
        expiryNotification: normalizeBoolean(monitor.expiry_notification),
        domainExpiryNotification: normalizeBoolean(monitor.domain_expiry_notification),
        ignoreTls: normalizeBoolean(monitor.ignore_tls),
        upsideDown: normalizeBoolean(monitor.upside_down),
        packetSize: present(monitor.packet_size),
        maxredirects: monitor.maxredirects,
        accepted_statuscodes: jsonSetting("accepted_statuscodes"),
        dns_resolve_type: monitor.dns_resolve_type,
        dns_resolve_server: monitor.dns_resolve_server,
        dns_last_result: monitor.dns_last_result,
        docker_container: monitor.docker_container,
        docker_host: monitor.docker_host,
        proxyId: monitor.proxy_id,
        notificationIDList: Object.fromEntries(
            (relations.notifications.get(id) ?? []).map(({ notification_id }) => [String(notification_id), true])
        ),
        tags: relations.tags.get(id) ?? [],
        maintenance: [id, ...tree.groupIDs(id)].some((group) => relations.maintained.has(group)),
        mqttTopic: present(monitor.mqtt_topic),
        mqttSuccessMessage: present(monitor.mqtt_success_message),
        mqttCheckType: present(monitor.mqtt_check_type),
        databaseQuery: present(monitor.database_query),
        authMethod: present(monitor.auth_method),
        grpcUrl: present(monitor.grpc_url),
        grpcProtobuf: present(monitor.grpc_protobuf),
        grpcMethod: present(monitor.grpc_method),
        grpcServiceName: present(monitor.grpc_service_name),
        grpcEnableTls: normalizeBoolean(monitor.grpc_enable_tls),
        radiusCalledStationId: present(monitor.radius_called_station_id),
        radiusCallingStationId: present(monitor.radius_calling_station_id),
        game: monitor.game,
        gamedigGivenPortOnly: normalizeBoolean(monitor.gamedig_given_port_only),
        httpBodyEncoding: present(monitor.http_body_encoding),
        jsonPath: present(monitor.json_path),
        expectedValue: present(monitor.expected_value),
        system_service_name: monitor.system_service_name,
        kafkaProducerTopic: present(monitor.kafka_producer_topic),
        kafkaProducerBrokers: jsonSetting("kafkaProducerBrokers"),
        kafkaProducerSsl: normalizeBoolean(monitor.kafka_producer_ssl),
        kafkaProducerAllowAutoTopicCreation: normalizeBoolean(monitor.kafka_producer_allow_auto_topic_creation),
        kafkaProducerMessage: present(monitor.kafka_producer_message),
        screenshot_delay: monitor.screenshot_delay,
        cacheBust: normalizeBoolean(monitor.cache_bust),
        remote_browser: monitor.remote_browser,
        snmpOid: present(monitor.snmp_oid),
        jsonPathOperator: present(monitor.json_path_operator),
        snmpVersion: present(monitor.snmp_version),
        smtpSecurity: present(monitor.smtp_security),
        rabbitmqNodes: jsonSetting("rabbitmqNodes"),
        conditions: jsonSetting("conditions"),
        ...unreadable,
        ipFamily: present(monitor.ip_family),
        expectedTlsAlert: monitor.expected_tls_alert,
        ping_numeric: normalizeBoolean(monitor.ping_numeric),
        ping_count: monitor.ping_count,
        ping_per_request_timeout: monitor.ping_per_request_timeout,
        saveResponse: normalizeBoolean(monitor.save_response),
        saveErrorResponse: normalizeBoolean(monitor.save_error_response),
        responseMaxLength: monitor.response_max_length ?? RESPONSE_BODY_LENGTH_DEFAULT,
        ...(includeSensitiveData && {
            ...secretSettings(monitor),
            kafkaProducerSaslOptions: jsonSetting("kafkaProducerSaslOptions"),
        }),
        includeSensitiveData,
    };
}

/** The monitors of an account for its clients, by ID. */
export const monitorList = Effect.fnUntraced(function* (
    userID: number | null,
    monitorIDs: ReadonlyArray<number> | null,
    isMaintenanceOpen: (maintenanceID: number) => Promise<boolean>
) {
    const monitors = yield* MonitorRepository.use((repository) => repository.ofOwner(userID, monitorIDs));
    const relations = yield* readRelations(
        monitors.map(({ id }) => id),
        isMaintenanceOpen
    );
    return Object.fromEntries(monitors.map((monitor) => [monitor.id, monitorJson(monitor, relations, true)]));
});
