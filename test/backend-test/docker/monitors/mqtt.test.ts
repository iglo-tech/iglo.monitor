/**
 * Runs an MQTT test with the
 * @param  {string} mqttSuccessMessage the message that the monitor expects
 * @param {null|"keyword"|"json-query"} mqttCheckType the type of check we perform
 * @param {string} receivedMessage what message is received from the mqtt channel
 * @param {string} monitorTopic which MQTT topic is monitored (wildcards are allowed)
 * @param {string} publishTopic to which MQTT topic the message is sent
 * @param {string|null} conditions JSON string of conditions or null
 * @returns {Promise<Heartbeat>} the heartbeat produced by the check
 */
import { describe, test, expect, beforeAll, afterAll, setDefaultTimeout } from "bun:test";
import { HiveMQContainer } from "@testcontainers/hivemq";
import type { StartedHiveMQContainer } from "@testcontainers/hivemq";
import mqtt from "mqtt";
import type { MqttClient } from "mqtt";
import { mqttCheck } from "@/server/monitor-types/mqtt";
import { asClass } from "@/../test/prepared-checks";
import { UP, PENDING } from "@/constants";

// HiveMQ Testcontainers startup can exceed Bun's default 5s per-test timeout.
const MQTT_TEST_TIMEOUT_MS = 120_000;
setDefaultTimeout(MQTT_TEST_TIMEOUT_MS);
let hiveMQContainer: StartedHiveMQContainer;

function publishRetained(client: MqttClient, topic: string, message: string) {
    return new Promise<void>((resolve, reject) => {
        client.publish(topic, message, { qos: 1, retain: true }, (error) => (error ? reject(error) : resolve()));
    });
}

async function testMqtt(
    mqttSuccessMessage: string,
    mqttCheckType: "keyword" | "json-query" | null,
    receivedMessage: string,
    monitorTopic = "test",
    publishTopic = "test",
    conditions: string | null = null
) {
    const connectionString = hiveMQContainer.getConnectionString();
    const monitor = {
        jsonPath: "firstProp", // always return firstProp for the json-query monitor
        hostname: connectionString.split(":", 2).join(":"),
        mqttTopic: monitorTopic,
        port: Number(connectionString.split(":")[2]),
        mqttUsername: null,
        mqttPassword: null,
        mqttWebsocketPath: null, // for WebSocket connections
        interval: 20,
        timeout: 1, // controls the timeout
        mqttSuccessMessage, // for keywords
        expectedValue: mqttSuccessMessage, // for json-query
        mqttCheckType,
        conditions, // for conditions system
    };
    const heartbeat = {
        msg: "",
        status: PENDING,
    };

    const testMqttClient = mqtt.connect(hiveMQContainer.getConnectionString());
    await new Promise<void>((resolve, reject) => {
        testMqttClient.once("connect", resolve);
        testMqttClient.once("error", reject);
    });
    await publishRetained(testMqttClient, publishTopic, receivedMessage);

    try {
        await asClass(mqttCheck).check(monitor, heartbeat, {});
    } finally {
        try {
            await publishRetained(testMqttClient, publishTopic, "");
        } finally {
            testMqttClient.end(true);
        }
    }
    return heartbeat;
}

describe.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))("MQTT", () => {
    beforeAll(async () => {
        // The image's Java 11 build cannot read cgroup metrics on some Docker hosts.
        hiveMQContainer = await new HiveMQContainer()
            .withEnvironment({ JAVA_TOOL_OPTIONS: "-XX:-UseContainerSupport -XX:ActiveProcessorCount=2 -Xmx512m" })
            .start();
    });

    afterAll(async () => {
        await hiveMQContainer?.stop();
    });

    test("check() sets status to UP when keyword is found in message (type=default)", async () => {
        const heartbeat = await testMqtt("KEYWORD", null, "-> KEYWORD <-");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: test; Message: -> KEYWORD <-");
    });

    test("check() sets status to UP when keyword is found in nested topic", async () => {
        const heartbeat = await testMqtt("KEYWORD", null, "-> KEYWORD <-", "a/b/c", "a/b/c");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: a/b/c; Message: -> KEYWORD <-");
    });

    test("check() sets status to UP when keyword is found in nested topic with special characters", async () => {
        const heartbeat = await testMqtt("KEYWORD", null, "-> KEYWORD <-", "a/'/$/./*/%", "a/'/$/./*/%");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: a/'/$/./*/%; Message: -> KEYWORD <-");
    });

    test("check() sets status to UP when keyword is found using # wildcard", async () => {
        const heartbeat = await testMqtt("KEYWORD", null, "-> KEYWORD <-", "a/#", "a/b/c");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: a/b/c; Message: -> KEYWORD <-");
    });

    test("check() sets status to UP when keyword is found using + wildcard", async () => {
        const heartbeat = await testMqtt("KEYWORD", null, "-> KEYWORD <-", "a/+/c", "a/b/c");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: a/b/c; Message: -> KEYWORD <-");
    });

    test("check() sets status to UP when keyword is found using + and # wildcards", async () => {
        const heartbeat = await testMqtt("KEYWORD", null, "-> KEYWORD <-", "a/+/c/#", "a/b/c/d/e");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: a/b/c/d/e; Message: -> KEYWORD <-");
    });

    test("check() rejects with timeout when topic does not match", async () => {
        await expect(testMqtt("keyword will not be checked anyway", null, "message", "x/y/z", "a/b/c")).rejects.toEqual(
            new Error("Timeout, Message not received")
        );
    });

    test("check() rejects with timeout when # wildcard is not last character", async () => {
        await expect(testMqtt("", null, "# should be last character", "#/c", "a/b/c")).rejects.toEqual(
            new Error("Timeout, Message not received")
        );
    });

    test("check() rejects with timeout when + wildcard topic does not match", async () => {
        await expect(testMqtt("", null, "message", "x/+/z", "a/b/c")).rejects.toEqual(
            new Error("Timeout, Message not received")
        );
    });

    test("check() sets status to UP when keyword is found in message (type=keyword)", async () => {
        const heartbeat = await testMqtt("KEYWORD", "keyword", "-> KEYWORD <-");
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: test; Message: -> KEYWORD <-");
    });

    test("check() rejects when keyword is not found in message (type=default)", async () => {
        await expect(testMqtt("NOT_PRESENT", null, "-> KEYWORD <-")).rejects.toEqual(
            new Error("Message Mismatch - Topic: test; Message: -> KEYWORD <-")
        );
    });

    test("check() rejects when keyword is not found in message (type=keyword)", async () => {
        await expect(testMqtt("NOT_PRESENT", "keyword", "-> KEYWORD <-")).rejects.toEqual(
            new Error("Message Mismatch - Topic: test; Message: -> KEYWORD <-")
        );
    });

    test("check() sets status to UP when json-query finds expected value", async () => {
        // works because the monitors' jsonPath is hard-coded to "firstProp"
        const heartbeat = await testMqtt("present", "json-query", '{"firstProp":"present"}');
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Message received, expected value is found");
    });

    test("check() rejects when json-query path returns undefined", async () => {
        // works because the monitors' jsonPath is hard-coded to "firstProp"
        await expect(testMqtt("[not_relevant]", "json-query", "{}")).rejects.toEqual(
            new Error("Message received but value is not equal to expected value, value was: [undefined]")
        );
    });

    test("check() rejects when json-query value does not match expected value", async () => {
        // works because the monitors' jsonPath is hard-coded to "firstProp"
        await expect(testMqtt("[wrong_success_messsage]", "json-query", '{"firstProp":"present"}')).rejects.toEqual(
            new Error("Message received but value is not equal to expected value, value was: [present]")
        );
    });

    // Conditions system tests
    test("check() sets status to UP when message condition matches (contains)", async () => {
        const conditions = JSON.stringify([
            {
                type: "expression",
                variable: "message",
                operator: "contains",
                value: "KEYWORD",
            },
        ]);
        const heartbeat = await testMqtt("", null, "-> KEYWORD <-", "test", "test", conditions);
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).toBe("Topic: test; Message: -> KEYWORD <-");
    });

    test("check() sets status to UP when topic condition matches (equals)", async () => {
        const conditions = JSON.stringify([
            {
                type: "expression",
                variable: "topic",
                operator: "equals",
                value: "sensors/temp",
            },
        ]);
        const heartbeat = await testMqtt("", null, "any message", "sensors/temp", "sensors/temp", conditions);
        expect(heartbeat.status).toBe(UP);
    });

    test("check() rejects when message condition does not match", async () => {
        const conditions = JSON.stringify([
            {
                type: "expression",
                variable: "message",
                operator: "contains",
                value: "EXPECTED",
            },
        ]);
        await expect(testMqtt("", null, "actual message without keyword", "test", "test", conditions)).rejects.toEqual(
            new Error("Conditions not met - Topic: test; Message: actual message without keyword")
        );
    });

    test("check() sets status to UP with multiple conditions (AND)", async () => {
        const conditions = JSON.stringify([
            {
                type: "expression",
                variable: "topic",
                operator: "equals",
                value: "test",
            },
            {
                type: "expression",
                variable: "message",
                operator: "contains",
                value: "success",
                andOr: "and",
            },
        ]);
        const heartbeat = await testMqtt("", null, "operation success", "test", "test", conditions);
        expect(heartbeat.status).toBe(UP);
    });
});
