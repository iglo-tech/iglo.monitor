import { describe, expect, test } from "bun:test";
import { checkJsonSettings, describeJsonSettings, findSettingsError } from "@/server/monitor-json-settings";
import type { JsonSettingName } from "@/server/monitor-json-settings";
import { isTimeOfDay } from "@/util/time";

const columns = {
    accepted_statuscodes: "accepted_statuscodes_json",
    conditions: "conditions",
    kafkaProducerBrokers: "kafkaProducerBrokers",
    kafkaProducerSaslOptions: "kafkaProducerSaslOptions",
    rabbitmqNodes: "rabbitmqNodes",
} as const;
const names = [
    "accepted_statuscodes",
    "conditions",
    "kafkaProducerBrokers",
    "kafkaProducerSaslOptions",
    "rabbitmqNodes",
] satisfies Array<JsonSettingName>;
const condition = { type: "expression", variable: "record", operator: "equals", value: "x", andOr: "and" };
const usable = {
    type: "http",
    accepted_statuscodes_json: '["200-299",404]',
    conditions: JSON.stringify([condition, { type: "group", children: [condition] }]),
    kafkaProducerBrokers: '["broker:9092"]',
    kafkaProducerSaslOptions: '{"mechanism":"plain"}',
    rabbitmqNodes: '["https://node.test"]',
};

describe.each(names)("%s", (name) => {
    const stored = (value: unknown) => ({ ...usable, [columns[name]]: value });

    test("is sent as it is stored", () => {
        const { value, unreadableSettings } = describeJsonSettings(usable);
        expect(JSON.stringify(value(name))).toBe(usable[columns[name]]);
        expect(unreadableSettings).toBeUndefined();
    });

    test.each(["not json", "5", '"text"', "[null]", "true"])("is named if %s is stored", (text) => {
        const monitor = stored(text);
        const { value, unreadableSettings } = describeJsonSettings(monitor);
        expect([value(name), unreadableSettings]).toEqual([null, [name]]);

        for (const untouched of [{}, { [name]: null }]) {
            expect(() => checkJsonSettings(untouched, monitor)).toThrow("cannot be read");
        }
        const replaced = { [name]: JSON.parse(usable[columns[name]]) };
        expect(() => checkJsonSettings(replaced, monitor)).not.toThrow();
    });

    test("is refused with a value that nobody could read later", () => {
        for (const value of ["text", 5, [null], [["nested"]]]) {
            expect(() => checkJsonSettings({ [name]: value }, usable)).toThrow("Invalid");
            expect(() => checkJsonSettings({ [name]: value }, null)).toThrow("Invalid");
        }
        expect(() => checkJsonSettings({}, usable)).not.toThrow();
    });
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
