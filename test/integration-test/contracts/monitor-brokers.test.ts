/** The MQTT and Kafka monitors: what decides, what is shown, and how long a check may take. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import net from "node:net";
import { ContractServer, record } from "./harness";
import type { Client, Fields } from "./harness";
import {
    checkBeat,
    checkStored,
    DOWN,
    expectNoSecret,
    refusedPort,
    UP,
    within,
    withoutInternals,
} from "./monitor-checks";
import { kafkaStandIn } from "./stand-ins/kafka";
import { mqttBroker } from "./stand-ins/mqtt";

setDefaultTimeout(60_000);

const password = "s3cret-Passw0rd";

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

/** What a check stored, without the time that it took. */
async function check(values: Fields) {
    const result = await checkBeat(client, { timeout: 10, ...values });
    expectNoSecret(server, result, [password]);
    return { ...result, ping: result.ping !== null };
}

const condition = (variable: string, operator: string, value: string) => ({
    type: "expression",
    variable,
    operator,
    value,
    andOr: "and",
});

describe("mqtt", () => {
    let broker: Awaited<ReturnType<typeof mqttBroker>>;
    beforeAll(async () => {
        broker = await mqttBroker({
            shop: "open today",
            json: '{"state":{"open":true,"visitors":12}}',
            empty: " ",
            words: "null undefined",
            null: "null",
            secret: `open ${password}`,
            bytes: Buffer.from([0x6f, 0x70, 0x65, 0x6e, 0xff]),
        });
    });
    afterAll(() => broker?.[Symbol.dispose]());

    const mqtt = (values: Fields = {}) => ({
        type: "mqtt",
        hostname: "127.0.0.1",
        port: broker.port,
        mqttTopic: "shop",
        mqttCheckType: "keyword",
        mqttSuccessMessage: "open",
        ...values,
    });
    const json = { mqttTopic: "json", mqttCheckType: "json-query" };

    test.each<[string, Fields]>([
        ["the text is found", {}],
        ["the text is missing", { mqttSuccessMessage: "closed" }],
        ["a topic with a wildcard", { mqttTopic: "shop/#" }],
        ["every topic of one level, with the first message", { mqttTopic: "+", mqttSuccessMessage: "" }],
        ["bytes that are no text", { mqttTopic: "bytes" }],
        ["a message with a password", { mqttTopic: "secret", mqttUsername: "user", mqttPassword: password }],
        ["a message with a password of an earlier type", { mqttTopic: "secret", rabbitmqPassword: password }],
        [
            "a message with a password, without the text",
            { mqttTopic: "secret", mqttSuccessMessage: "closed", mqttUsername: "user", mqttPassword: password },
        ],
        ["JSON query: the value is right", { ...json, jsonPath: "state.visitors", expectedValue: "12" }],
        ["JSON query: a truth value", { ...json, jsonPath: "state.open", expectedValue: "true" }],
        ["JSON query: the value is wrong", { ...json, jsonPath: "state.visitors", expectedValue: "13" }],
        ["JSON query: no such value", { ...json, jsonPath: "state.closed", expectedValue: "12" }],
        ["JSON query: an object", { ...json, jsonPath: "state", expectedValue: "12" }],
        ["JSON query: a query that cannot be read", { ...json, jsonPath: "state.(", expectedValue: "12" }],
        ["JSON query: a message that is not JSON", { ...json, mqttTopic: "shop", jsonPath: "$", expectedValue: "12" }],
        ["an unknown kind of check", { mqttCheckType: "other" }],
        [
            "condition on the message",
            { conditions: [condition("message", "contains", "open")], mqttSuccessMessage: "x" },
        ],
        ["condition on the topic", { conditions: [condition("topic", "equals", "shop")] }],
        ["condition that is not met", { conditions: [condition("topic", "equals", "other")] }],
        [
            "condition on a JSON value",
            { ...json, conditions: [condition("json_value", "gt", "11")], jsonPath: "state.visitors" },
        ],
        [
            "condition on a JSON value that is not met",
            { ...json, conditions: [condition("json_value", "gt", "12")], jsonPath: "state.visitors" },
        ],
        [
            "condition on the value of a message that is not JSON",
            { conditions: [condition("json_value", "equals", "")], jsonPath: "state" },
        ],
        [
            "condition with a password in the message",
            {
                mqttTopic: "secret",
                conditions: [condition("message", "contains", "open")],
                mqttUsername: "user",
                mqttPassword: password,
            },
        ],
        ["a scheme in the host", { hostname: "mqtt://127.0.0.1" }],
        ["a web address as the host", { hostname: "http://127.0.0.1" }],
        // Bug #641: these two do not say that the topic is the reason.
        ["no topic", { mqttTopic: "", timeout: 2 }],
        ["a topic that MQTT does not allow", { mqttTopic: "shop/#/x", timeout: 2 }],
    ])("%s", async (_name, values) => {
        const { msg, ...result } = await check(mqtt(values));
        expect({ ...result, msg: msg.replaceAll(String(broker.port), "<port>") }).toMatchSnapshot();
        expect(await broker.allClosed()).toBe(true);
    });

    test("TLS with a server that has none", async () => {
        const { msg, ...result } = await check(mqtt({ hostname: "mqtts://127.0.0.1", timeout: 2 }));
        expect(result).toEqual({ status: DOWN, ping: false });
        // The text is the one of Bun: 1.5.0, which runs the source, and the compiler of the binary (1.4.6) differ.
        expect([
            "Client network socket disconnected before secure TLS connection was established",
            "Socket is closed",
        ]).toContain(msg);
        expect(await broker.allClosed()).toBe(true);
    });

    test.each([
        ["mqtt", "/mqtt"],
        ["/mqtt", "/mqtt"],
        ["", "/"],
    ])("over a WebSocket with the path %p", async (mqttWebsocketPath, path) => {
        const asked: Array<string> = [];
        using gate = Bun.serve<{ broker: net.Socket }>({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request, bun) {
                asked.push(new URL(request.url).pathname);
                const data = { broker: net.connect(broker.port, "127.0.0.1") };
                const headers = { "sec-websocket-protocol": "mqtt" };
                return bun.upgrade(request, { data, headers }) ? undefined : new Response("no", { status: 400 });
            },
            websocket: {
                open: (socket) => void socket.data.broker.on("data", (chunk) => void socket.send(chunk)),
                message: (socket, message) => void socket.data.broker.write(message),
                close: (socket) => void socket.data.broker.destroy(),
            },
        });
        const values = mqtt({ hostname: "ws://127.0.0.1", port: gate.port, mqttWebsocketPath });
        expect(await check(values)).toEqual({ status: UP, msg: "Topic: shop; Message: open today", ping: true });
        expect(asked).toEqual([path]);
        expect(await broker.allClosed()).toBe(true);
    });

    test.each<[string, Record<string, string | null>]>([
        ["text", { mqtt_success_message: null }],
        ["topic", { mqtt_topic: null }],
        ["kind of check", { mqtt_check_type: "" }],
        // The last word of the message is what an empty setting stands for.
        ["text, and a message that says null", { mqtt_topic: "null", mqtt_success_message: null }],
        ["text, and a message that says undefined", { mqtt_topic: "words", mqtt_success_message: null }],
        ["JSON query", { mqtt_topic: "json", mqtt_check_type: "json-query", json_path: null, expected_value: null }],
        [
            "value, and the JSON query finds none",
            { mqtt_topic: "json", mqtt_check_type: "json-query", json_path: "state.closed", expected_value: null },
        ],
        [
            "value, and the JSON query finds one",
            { mqtt_topic: "json", mqtt_check_type: "json-query", json_path: "state.open", expected_value: null },
        ],
    ])("no stored %s", async (_name, columns) => {
        const { status, msg } = await checkStored(server, client, mqtt({ timeout: 2 }), columns);
        expect({ status, msg: withoutInternals(msg) }).toMatchSnapshot();
    });

    test("an alert calls an empty kind of check a keyword check once there was a message", async () => {
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };
        const { id } = record(await client.request("addNotification", hook, null));
        const alerted = async (values: Fields) => {
            server.outbound.requests.length = 0;
            const notificationIDList = { [String(id)]: true };
            const stored = { mqtt_check_type: "" };
            const { status } = await checkStored(server, client, mqtt({ notificationIDList, ...values }), stored);
            expect(status).toBe(DOWN);
            const [alert] = server.outbound.requests.filter(({ url }) => url === hook.webhookURL);
            return record(record(JSON.parse(alert?.body ?? "{}")).monitor).mqttCheckType;
        };
        expect(await alerted({ mqttSuccessMessage: "closed" })).toBe("keyword");
        expect(await alerted({ mqttTopic: "silent", timeout: 1 })).toBe("");
    });
});

const kafka = (ports: Array<number>, values: Fields = {}) => ({
    type: "kafka-producer",
    kafkaProducerBrokers: ports.map((port) => `127.0.0.1:${port}`),
    kafkaProducerTopic: "shop",
    kafkaProducerMessage: "hello from the monitor",
    ...values,
});

describe("kafka-producer", () => {
    const login = { mechanism: "plain", username: "user", password };

    test("the message arrives, and every connection is closed", async () => {
        using broker = kafkaStandIn();
        expect(await check(kafka([broker.port]))).toEqual({ status: UP, msg: "Message sent successfully", ping: true });
        expect(broker.messages).toHaveLength(1);
        expect(broker.messages[0]).toContain("hello from the monitor");
        expect(await broker.allClosed()).toBe(true);
    });

    test("a login", async () => {
        using broker = kafkaStandIn({ password });
        const sasl = { kafkaProducerSaslOptions: login };
        expect(await check(kafka([broker.port], sasl))).toMatchObject({ status: UP });
        expect(broker.requests).toContain("login");
    });

    test.each<[string, Parameters<typeof kafkaStandIn>[0], Fields]>([
        ["a topic that is not there", { topicError: 3 }, {}],
        ["a message that is refused", { messageError: 10 }, {}],
        ["a login that has no user", {}, { kafkaProducerSaslOptions: { mechanism: "plain" } }],
        ["a kind of login that nobody knows", {}, { kafkaProducerSaslOptions: { mechanism: "other" } }],
        ["TLS with a broker that has none", {}, { kafkaProducerSsl: true, timeout: 4 }],
    ])("%s", async (_name, behaviour, values) => {
        using broker = kafkaStandIn(behaviour);
        const { msg, ...result } = await check(kafka([broker.port], values));
        expect({ ...result, msg: msg.replaceAll(String(broker.port), "<port>") }).toMatchSnapshot();
        expect(await broker.allClosed()).toBe(true);
    });

    test("one of the brokers is enough, and there has to be one", async () => {
        using broker = kafkaStandIn();
        expect((await check(kafka([broker.port, broker.port]))).status).toBe(UP);
        expect(await check(kafka([]))).toMatchSnapshot("none");
        expect((await check(kafka([refusedPort(), refusedPort()]))).status).toBe(DOWN);
    });

    test.each(["versions", "metadata", "produce"] as const)(
        "a broker that does not answer the request %p is down in time",
        async (mutedAt) => {
            using broker = kafkaStandIn({ mutedAt });
            const result = await within(6, () => check(kafka([broker.port], { timeout: 4 })));
            expect(result).toMatchSnapshot();
            expect(await broker.allClosed()).toBe(true);
        }
    );

    test.each<[string, Record<string, string | null>]>([
        ["message", { kafka_producer_message: null }],
        ["topic", { kafka_producer_topic: null }],
        ["login", { kafka_producer_sasl_options: null }],
        ["brokers", { kafka_producer_brokers: null }],
        ["text in the settings", { kafka_producer_brokers: "", kafka_producer_sasl_options: "" }],
        ["kind of login", { kafka_producer_sasl_options: "{}" }],
        ["login, but null", { kafka_producer_sasl_options: "null" }],
        ["brokers, but null", { kafka_producer_brokers: "null" }],
        ["brokers, but a number", { kafka_producer_brokers: "[9092]" }],
    ])("no stored %s", async (_name, columns) => {
        using broker = kafkaStandIn();
        const { status, msg } = await checkStored(server, client, kafka([broker.port], { timeout: 4 }), columns);
        expect({
            status,
            msg: withoutInternals(msg.replaceAll(String(broker.port), "<port>")),
        }).toMatchSnapshot();
        expect(broker.messages).toEqual([]);
    });

    // The last test, because it leaves the password in the output of the server.
    test("a login that the broker refuses, with the password in its answer", async () => {
        using broker = kafkaStandIn({ password: "another", refusal: `Not ${password}` });
        const values = kafka([broker.port], { kafkaProducerSaslOptions: login, timeout: 10 });
        const { status, msg, ping } = await checkBeat(client, values);
        // Bug #640: the host is the one of an unused setting.
        expect({ status, msg, ping }).toMatchSnapshot();
        expect(msg).not.toContain(password);
        // Bug #638: the client library has a log of its own.
        expect(server.output()).toContain(`Not ${password}`);
        expect(await broker.allClosed()).toBe(true);
    });
});
