import { describe, expect, test } from "bun:test";
import { evaluateExpressionGroup } from "@/server/monitor-conditions/evaluator";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { checkJsonSettings, describeJsonSettings, findSettingsError } from "@/server/monitor-json-settings";
import type { MonitorValues } from "@/server/monitor-record";
import type { JsonSettingName } from "@/server/monitor-json-settings";
import { isTimeOfDay } from "@/util/time";

const names = [
    "accepted_statuscodes",
    "conditions",
    "kafkaProducerBrokers",
    "kafkaProducerSaslOptions",
    "rabbitmqNodes",
] satisfies Array<JsonSettingName>;
const columns = {
    accepted_statuscodes: "accepted_statuscodes_json",
    conditions: "conditions",
    kafkaProducerBrokers: "kafka_producer_brokers",
    kafkaProducerSaslOptions: "kafka_producer_sasl_options",
    rabbitmqNodes: "rabbitmq_nodes",
} as const;
const problems = {
    accepted_statuscodes: /^accepted_statuscodes must be a list|^Accepted status codes are not all strings/,
    conditions: /^conditions must /,
    kafkaProducerBrokers: /^kafkaProducerBrokers (must be a list|are not all strings)/,
    kafkaProducerSaslOptions: /^kafkaProducerSaslOptions must be an object/,
    rabbitmqNodes: /^rabbitmqNodes (must be a list|are not all strings)/,
};
const condition = { type: "expression", variable: "record", operator: "equals", value: "x", andOr: "and" };
const usable = {
    type: "http",
    accepted_statuscodes_json: '["200-299","404"]',
    conditions: JSON.stringify([condition, { type: "group", children: [condition] }]),
    kafka_producer_brokers: '["broker:9092"]',
    kafka_producer_sasl_options: '{"mechanism":"plain"}',
    rabbitmq_nodes: '["https://node.test"]',
};

describe.each(names)("%s", (name) => {
    const stored = (value: string) => ({ ...usable, [columns[name]]: value });

    test("is sent as it is stored", () => {
        const { value, unreadableSettings } = describeJsonSettings(usable);
        expect(JSON.stringify(value(name))).toBe(usable[columns[name]]);
        expect(unreadableSettings).toBeUndefined();
    });

    test.each(["not json", "5", '"text"', "[null]", "true"])("is named if %s is stored", (text) => {
        const monitor = stored(text);
        const { value, unreadableSettings } = describeJsonSettings(monitor);
        expect([value(name), unreadableSettings]).toEqual([null, [name]]);

        expect(() => checkJsonSettings(monitor, { [name]: null }, monitor)).toThrow("cannot be read");
        expect(() => checkJsonSettings(monitor, {}, monitor)).not.toThrow();
        const replaced = { [name]: JSON.parse(usable[columns[name]]) };
        expect(() => checkJsonSettings({ ...usable }, replaced, monitor)).not.toThrow();
    });

    test("is refused with a value that nobody could read later", () => {
        const others: MonitorValues = { ...usable, [columns[name]]: undefined };
        for (const text of ['"text"', "5", "[null]", '[["nested"]]', "not json", "true"]) {
            const row = { ...others, [columns[name]]: text };
            expect(() => checkJsonSettings(row, { [name]: "sent" }, usable)).toThrow(problems[name]);
            expect(() => checkJsonSettings(row, {}, null)).toThrow(problems[name]);
        }
        expect(() => checkJsonSettings(others, {}, null)).not.toThrow();
        expect(() => checkJsonSettings(usable, {}, usable)).not.toThrow();
    });
});

test.each(names)("%s is checked if the same unreadable value is sent again", (name) => {
    const monitor = { ...usable, [columns[name]]: '"text"' };
    expect(() => checkJsonSettings(monitor, { [name]: "text" }, monitor)).toThrow(problems[name]);
});

test.each(["accepted_statuscodes", "kafkaProducerBrokers", "rabbitmqNodes"] as const)(
    "old numbers in %s stay allowed until the list changes, however they are written",
    (name) => {
        const saved = { ...usable, [columns[name]]: "[200]" };
        for (const text of ["[200]", "[ 200 ]", "[\n200]"]) {
            const previous = { ...usable, [columns[name]]: text };
            expect(() => checkJsonSettings(saved, { [name]: [200] }, previous)).not.toThrow();
            const changed = { ...usable, [columns[name]]: "[200,201]" };
            expect(() => checkJsonSettings(changed, { [name]: [200, 201] }, previous)).toThrow(problems[name]);
        }
    }
);

const conditionGroup = (children?: unknown) => ({ type: "group", andOr: "or", children });
const { type: _type, ...untyped } = condition;

test.each([
    [[], true],
    [[untyped], true],
    [[{ ...condition, type: "other" }], true],
    [[conditionGroup([])], true],
    [[conditionGroup([untyped])], true],
    [[null], false],
    [["a"], false],
    [[[]], false],
    [[conditionGroup()], false],
    [[conditionGroup([null])], false],
    [[conditionGroup({})], false],
])("the conditions %j are readable: %p", (conditions, isReadable) => {
    const monitor = { ...usable, conditions: JSON.stringify(conditions) };
    expect(describeJsonSettings(monitor).unreadableSettings).toEqual(isReadable ? undefined : ["conditions"]);
});

test("numbers in the status codes stay readable, but new ones are refused", () => {
    const changed = { ...usable, accepted_statuscodes_json: "[404]" };
    const sent = { accepted_statuscodes: [404] };
    expect(() => checkJsonSettings(changed, sent, usable)).toThrow("Accepted status codes are not all strings");
    expect(describeJsonSettings(changed).unreadableSettings).toBeUndefined();
});

test("a setting that was never stored has its usual value, except the status codes", () => {
    const { value, unreadableSettings } = describeJsonSettings({});
    expect(names.map(value)).toEqual([null, [], [], { mechanism: "None" }, []]);
    expect(unreadableSettings).toEqual(["accepted_statuscodes"]);
});

const text = (labels: string) => `Not checked: the stored ${labels} cannot be read. Edit the monitor.`;

test("a check fails only because of the settings that it uses", () => {
    const broken = Object.fromEntries(Object.values(columns).map((column) => [column, "not json"]));
    const reason = (type: string, supportsConditions = false, subtype?: string) =>
        findSettingsError({ ...broken, type, subtype }, supportsConditions)?.message;
    for (const type of ["http", "keyword", "json-query", "steam", "websocket-upgrade"]) {
        expect([type, reason(type)]).toEqual([type, text("accepted status codes")]);
    }
    expect(reason("globalping", false, "http")).toBe(text("accepted status codes"));
    expect(reason("globalping", false, "ping")).toBeUndefined();
    expect(reason("kafka-producer")).toBe(text("Kafka brokers and Kafka SASL options"));
    expect(reason("rabbitmq")).toBe(text("RabbitMQ nodes"));
    expect(reason("dns", true)).toBe(text("conditions"));
    expect(reason("ping")).toBeUndefined();
    expect(findSettingsError(usable, true)).toBeNull();
});

test("a time of day", () => {
    expect(["0:00", "09:30", "23:59", "10:00:00", "10:00:00.000"].filter((time) => !isTimeOfDay(time))).toEqual([]);
    expect([null, undefined, "", "5", "24:00", "10:60", "10:", "not json", "a:b", -1].filter(isTimeOfDay)).toEqual([]);
});

const nested = (levels: number) =>
    `${'[{"type":"group","children":'.repeat(levels - 1)}[{"type":"expression","variable":"result","operator":"equals","value":"1"}]${"}]".repeat(levels - 1)}`;

test("conditions can have 1000 levels, and more cannot be read", () => {
    const deepest = { type: "mysql", conditions: nested(1000) };
    expect(findSettingsError(deepest, true)).toBeNull();
    const group = ConditionExpressionGroup.fromMonitor(deepest);
    expect(group && evaluateExpressionGroup(group, { result: "1" })).toBe(true);
    expect(findSettingsError({ type: "mysql", conditions: nested(1001) }, true)?.message).toBe(
        "Not checked: the stored conditions cannot be read. Edit the monitor."
    );
});
