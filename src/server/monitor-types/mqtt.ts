import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import mqtt from "mqtt";
import { UP } from "@/constants";
import { checkedText, CheckError, checkError } from "@/server/connection-error";
import { evaluateJsonata } from "@/server/json-query";
import { evaluateConditions } from "@/server/monitor-conditions/evaluator";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { checkFailed } from "@/server/monitor-types/check";
import type { CheckFailed, MonitorCheck } from "@/server/monitor-types/check";
import { withConnection } from "@/server/monitor-types/connection";
import { pending } from "@/server/monitor-types/pending";

/** The other columns stay, so that the message of an up check hides what is private in them. */
const MqttSettings = Schema.StructWithRest(
    Schema.Struct({
        hostname: Schema.NullOr(Schema.String),
        port: Schema.NullOr(Schema.Number),
        mqtt_topic: Schema.NullOr(Schema.String),
        mqtt_username: Schema.NullOr(Schema.String),
        mqtt_password: Schema.NullOr(Schema.String),
        mqtt_websocket_path: Schema.NullOr(Schema.String),
        mqtt_check_type: Schema.NullOr(Schema.String),
        mqtt_success_message: Schema.NullOr(Schema.String),
        json_path: Schema.NullOr(Schema.String),
        expected_value: Schema.NullOr(Schema.String),
        conditions: Schema.Unknown,
        timeout: Schema.Number,
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
);
type MqttSettings = typeof MqttSettings.Type;

interface Message {
    readonly topic: string;
    readonly text: string;
}

function addressOf({ hostname, port, mqtt_websocket_path }: MqttSettings) {
    const host = /^(?:http|mqtt|ws)s?:\/\//.test(String(hostname)) ? String(hostname) : `mqtt://${hostname}`;
    const path = /^wss?:\/\//.test(host) ? (mqtt_websocket_path ?? "") : "";
    return `${host}:${port}${path === "" || path.startsWith("/") ? path : `/${path}`}`;
}

/** Connects at once. The first message settles the outcome. */
function openClient(settings: MqttSettings) {
    const timeoutMs = settings.timeout * 1000;
    const { outcome, succeed, fail } = pending<Message>();
    const client = mqtt.connect(addressOf(settings), {
        ...(settings.mqtt_username !== null && { username: settings.mqtt_username }),
        ...(settings.mqtt_password !== null && { password: settings.mqtt_password }),
        clientId: `iglo-monitor_${Math.random().toString(16).slice(2, 10)}`,
        connectTimeout: timeoutMs,
        reconnectPeriod: 0,
    });
    client.on("connect", () => {
        const { mqtt_topic } = settings;
        if (mqtt_topic === null) {
            fail(new CheckError("Cannot subscribe topic"));
        } else {
            // Bug #641: the library says in the callback that it refuses a topic.
            client.subscribe(mqtt_topic, () => {});
        }
    });
    client.on("error", fail);
    client.on("message", (topic, message) => {
        succeed({ topic, text: message.toString("utf8") });
    });
    return { client, outcome };
}

const receive = (settings: MqttSettings) => {
    const timeoutMs = settings.timeout * 1000;
    return withConnection(
        {
            name: "MQTT",
            open: Effect.try({ try: () => openClient(settings), catch: checkFailed }),
            cut: ({ client }) => void client.end(true),
        },
        timeoutMs,
        ({ outcome }) =>
            outcome.pipe(
                Effect.timeoutOrElse({
                    duration: timeoutMs,
                    orElse: () => Effect.fail(checkFailed(new CheckError("Timeout, Message not received"))),
                })
            )
    );
};

/** The value of the JSON query in a message. */
const queryMessage = (path: string | null, text: string) =>
    Effect.try({
        try: () => {
            const parsed: unknown = JSON.parse(text);
            return parsed;
        },
        catch: checkFailed,
    }).pipe(
        // The library refuses an empty setting itself.
        Effect.flatMap((parsed) => evaluateJsonata((path ?? undefined) as string, parsed))
    );

/** Whether the message is right. Fails if it is not, and returns what an up monitor shows. */
const judge = Effect.fnUntraced(function* (
    settings: MqttSettings,
    { topic, text }: Message
): Effect.fn.Return<string, CheckFailed> {
    const { mqtt_topic, mqtt_success_message, json_path, expected_value } = settings;
    const shown = checkedText(settings)`Topic: ${topic}; Message: ${text}`;

    const conditions = yield* Effect.try({
        try: () => ConditionExpressionGroup.fromMonitor(settings),
        catch: checkFailed,
    });
    if (conditions !== null && conditions.children.length > 0) {
        // A message that is not JSON has an empty value.
        const value = json_path ? yield* Effect.orElseSucceed(queryMessage(json_path, text), () => null) : null;
        const found = { topic, message: text, json_value: value === null || value === undefined ? "" : String(value) };
        const isMet = yield* Effect.mapError(Effect.fromResult(evaluateConditions(conditions, found)), checkFailed);
        return isMet ? shown : yield* checkFailed(checkError`Conditions not met - Topic: ${topic}; Message: ${text}`);
    }

    const checkType = settings.mqtt_check_type || "keyword";
    if (checkType === "keyword") {
        // An empty setting is looked for as "undefined".
        return text.includes(String(mqtt_success_message ?? undefined))
            ? shown
            : yield* checkFailed(checkError`Message Mismatch - Topic: ${mqtt_topic}; Message: ${text}`);
    }
    if (checkType === "json-query") {
        const value = yield* queryMessage(json_path, text);
        // No value is right if none is expected.
        const found = value === null || value === undefined ? null : String(value);
        return found === expected_value
            ? "Message received, expected value is found"
            : yield* checkFailed(
                  checkError`Message received but value is not equal to expected value, value was: [${value}]`
              );
    }
    return yield* checkFailed(new CheckError("Unknown MQTT Check Type"));
});

/** Waits for the first message of a topic. */
export const mqttCheck: MonitorCheck<MqttSettings> = {
    config: MqttSettings,
    check: Effect.fnUntraced(function* (settings, memory) {
        const message = yield* Effect.scoped(receive(settings));
        if (!settings.mqtt_check_type) {
            memory.mqttCheckType = "keyword";
        }
        return { status: UP, msg: yield* judge(settings, message) };
    }),
};
