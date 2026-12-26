import { connect, isIP } from "node:net";
import type { Socket } from "node:net";
import tls from "node:tls";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Kafka } from "kafkajs";
import type { ISocketFactory, KafkaConfig, SASLOptions } from "kafkajs";
import { UP } from "@/constants";
import { version } from "@/package-meta";
import { CheckError, checkError } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, withConnection } from "@/server/monitor-types/connection";

const KEEP_ALIVE_MS = 60_000;

const KafkaSettings = Schema.Struct({
    kafka_producer_brokers: Schema.Unknown,
    kafka_producer_topic: Schema.NullOr(Schema.String),
    kafka_producer_message: Schema.NullOr(Schema.String),
    kafka_producer_allow_auto_topic_creation: Schema.Boolean,
    kafka_producer_ssl: Schema.Boolean,
    kafka_producer_sasl_options: Schema.Unknown,
    timeout: Schema.Number,
});
type KafkaSettings = typeof KafkaSettings.Type;

/** An empty setting fails like text that is not JSON. */
const readJson = (stored: unknown) => parseJsonSetting(String(stored ?? undefined));

/** Only "None" means no login. The library refuses one that it does not know. */
const isLogin = (value: unknown): value is SASLOptions =>
    !(typeof value === "object" && value !== null && "mechanism" in value && value.mechanism === "None");

/** The library cannot end a connection that waits for an answer, so the sockets are kept here. */
function trackSockets() {
    const sockets = new Set<Socket>();
    let isCut = false;
    const open: ISocketFactory = ({ host, port, ssl, onConnect }) => {
        const target = { host, port };
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- tsgolint reads `tls.connect` as an error type, tsc does not.
        const socket: Socket = ssl
            ? tls.connect({ ...target, ...(isIP(host) === 0 && { servername: host }), ...ssl }, onConnect)
            : connect(target, onConnect);
        socket.setKeepAlive(true, KEEP_ALIVE_MS);
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        if (isCut) {
            socket.destroy();
        }
        return socket;
    };
    const cut = () => {
        isCut = true;
        for (const socket of sockets) {
            socket.destroy();
        }
    };
    return { open, cut };
}

function openProducer(settings: KafkaSettings, login: unknown) {
    const timeoutMs = settings.timeout * 1000;
    const requestTimeout = Math.max(1, Math.floor(timeoutMs / 2));
    const brokers = readJson(settings.kafka_producer_brokers);
    const { open, cut } = trackSockets();
    const config: KafkaConfig = {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The library checks the list and says what is wrong.
        brokers: brokers as Array<string>,
        clientId: `iglo.monitor/${version}`,
        ...(isLogin(login) && { sasl: login }),
        retry: { retries: 0 },
        ssl: settings.kafka_producer_ssl,
        connectionTimeout: Math.min(timeoutMs, requestTimeout),
        requestTimeout,
        socketFactory: open,
    };
    const producer = new Kafka(config).producer({
        allowAutoTopicCreation: settings.kafka_producer_allow_auto_topic_creation,
        retry: { retries: 0 },
    });
    return { producer, cut };
}

/** The library refuses a message without a value, but it would send `null`. */
const valueOf = (message: string | null) => (message ?? undefined) as string;

/** Sends one message. */
export const kafkaProducerCheck: MonitorCheck<KafkaSettings> = {
    config: KafkaSettings,
    check: Effect.fnUntraced(function* (settings) {
        const start = yield* Clock.currentTimeMillis;
        const timeoutMs = settings.timeout * 1000;
        const { kafka_producer_topic: topic, kafka_producer_message: message } = settings;
        const login = yield* Effect.try({
            try: () => readJson(settings.kafka_producer_sasl_options),
            catch: checkFailed,
        });
        if (login === null) {
            // The library would send the message without a login.
            return yield* checkFailed(new CheckError("The Kafka login is null"));
        }
        yield* withConnection(
            {
                name: "Kafka",
                open: Effect.try({ try: () => openProducer(settings, login), catch: checkFailed }),
                close: ({ producer }) => attempt(() => producer.disconnect()),
                cut: ({ cut }) => cut(),
            },
            timeoutMs,
            ({ producer }) =>
                attempt(() => producer.connect()).pipe(
                    Effect.mapError(({ cause }) => checkFailed(checkError`Error in producer connection: ${cause}`)),
                    Effect.andThen(
                        attempt(() =>
                            producer.send({ topic: topic ?? "", messages: [{ value: valueOf(message) }] })
                        ).pipe(Effect.mapError(({ cause }) => checkFailed(checkError`Error sending message: ${cause}`)))
                    ),
                    Effect.timeoutOrElse({
                        duration: timeoutMs,
                        orElse: () => Effect.fail(checkFailed(new CheckError("Timeout"))),
                    })
                )
        );
        return { status: UP, msg: "Message sent successfully", ping: (yield* Clock.currentTimeMillis) - start };
    }),
};
