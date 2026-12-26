import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { CheckFindings } from "@/server/monitor-record";
import { prepareCheck } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";

/** The settings by the names that the old types use, with any value. */
interface Settings {
    readonly databaseConnectionString?: unknown;
    readonly databaseQuery?: unknown;
    readonly jsonPath?: unknown;
    readonly expectedValue?: unknown;
    readonly ignoreTls?: unknown;
    readonly timeout?: unknown;
    readonly hostname?: unknown;
    readonly port?: unknown;
    readonly smtpSecurity?: unknown;
    readonly mqttTopic?: unknown;
    readonly mqttUsername?: unknown;
    readonly mqttPassword?: unknown;
    readonly mqttWebsocketPath?: unknown;
    readonly mqttCheckType?: unknown;
    readonly mqttSuccessMessage?: unknown;
    readonly conditions?: unknown;
    readonly rabbitmqNodes?: unknown;
    readonly rabbitmqUsername?: unknown;
    readonly rabbitmqPassword?: unknown;
    readonly grpcUrl?: unknown;
    readonly grpcProtobuf?: unknown;
    readonly grpcServiceName?: unknown;
    readonly grpcMethod?: unknown;
    readonly grpcBody?: unknown;
    readonly keyword?: unknown;
    readonly kafkaProducerBrokers?: unknown;
    readonly kafkaProducerTopic?: unknown;
    readonly kafkaProducerMessage?: unknown;
    readonly kafkaProducerSaslOptions?: unknown;
    readonly grpcEnableTls?: unknown;
    readonly invertKeyword?: unknown;
    readonly kafkaProducerSsl?: unknown;
    readonly kafkaProducerAllowAutoTopicCreation?: unknown;
    readonly radiusPassword?: unknown;
    readonly basic_auth_user?: unknown;
    readonly basic_auth_pass?: unknown;
    readonly game?: unknown;
    readonly gamedigGivenPortOnly?: unknown;
    readonly gamedigToken?: unknown;
    readonly maxredirects?: unknown;
    readonly acceptedStatuscodes?: ReadonlyArray<unknown>;
    readonly packetSize?: unknown;
}

const columnsOf = (monitor: Settings) => ({
    database_connection_string: monitor.databaseConnectionString ?? null,
    database_query: monitor.databaseQuery ?? null,
    json_path: monitor.jsonPath ?? null,
    expected_value: monitor.expectedValue ?? null,
    ignore_tls: Boolean(monitor.ignoreTls),
    timeout: monitor.timeout ?? 20,
    hostname: monitor.hostname ?? null,
    port: monitor.port ?? null,
    smtp_security: monitor.smtpSecurity ?? null,
    mqtt_topic: monitor.mqttTopic ?? null,
    mqtt_username: monitor.mqttUsername ?? null,
    mqtt_password: monitor.mqttPassword ?? null,
    mqtt_websocket_path: monitor.mqttWebsocketPath ?? null,
    mqtt_check_type: monitor.mqttCheckType ?? null,
    mqtt_success_message: monitor.mqttSuccessMessage ?? null,
    conditions: monitor.conditions ?? null,
    rabbitmq_nodes: monitor.rabbitmqNodes ?? null,
    rabbitmq_username: monitor.rabbitmqUsername ?? null,
    rabbitmq_password: monitor.rabbitmqPassword ?? null,
    grpc_url: monitor.grpcUrl ?? null,
    grpc_protobuf: monitor.grpcProtobuf ?? null,
    grpc_service_name: monitor.grpcServiceName ?? null,
    grpc_method: monitor.grpcMethod ?? null,
    grpc_body: monitor.grpcBody ?? null,
    keyword: monitor.keyword ?? null,
    kafka_producer_brokers: monitor.kafkaProducerBrokers ?? null,
    kafka_producer_topic: monitor.kafkaProducerTopic ?? null,
    kafka_producer_message: monitor.kafkaProducerMessage ?? null,
    kafka_producer_sasl_options: monitor.kafkaProducerSaslOptions ?? null,
    grpc_enable_tls: Boolean(monitor.grpcEnableTls),
    invert_keyword: Boolean(monitor.invertKeyword),
    kafka_producer_ssl: Boolean(monitor.kafkaProducerSsl),
    kafka_producer_allow_auto_topic_creation: Boolean(monitor.kafkaProducerAllowAutoTopicCreation),
    radius_password: monitor.radiusPassword ?? null,
    basic_auth_user: monitor.basic_auth_user ?? null,
    basic_auth_pass: monitor.basic_auth_pass ?? null,
    game: monitor.game ?? null,
    gamedig_given_port_only: Boolean(monitor.gamedigGivenPortOnly),
    gamedig_token: monitor.gamedigToken ?? null,
    maxredirects: monitor.maxredirects ?? 10,
    accepted_statuscodes_json: JSON.stringify(monitor.acceptedStatuscodes ?? ["200-299"]),
    packet_size: monitor.packetSize ?? 56,
});

/** Runs a rewritten type as the old ones ran: it fills in the beat, and fails with the error of the driver. */
export const asClass = <Config>(type: MonitorCheck<Config>) => {
    const run = prepareCheck(type);
    return {
        check: async (
            monitor: Settings,
            beat: Partial<CheckFindings> = {},
            _server?: unknown,
            signal?: AbortSignal
        ) => {
            const outcome = await Effect.runPromise(Effect.result(run(columnsOf(monitor))), { signal });
            if (Result.isFailure(outcome)) {
                Object.assign(beat, outcome.failure.findings);
                throw outcome.failure.cause;
            }
            Object.assign(beat, outcome.success);
        },
    };
};
