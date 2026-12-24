import { expect, test } from "bun:test";
import { findMissingList, findUnreadableSchedule, initialSetting } from "@/util/unreadable-settings";

test.each([
    ["accepted_statuscodes", "http", ["200-299"]],
    ["accepted_statuscodes", "websocket-upgrade", ["1000"]],
    ["conditions", "dns", []],
    ["kafkaProducerBrokers", "kafka-producer", []],
    ["kafkaProducerSaslOptions", "kafka-producer", { mechanism: "None" }],
    ["rabbitmqNodes", "rabbitmq", []],
])("the default of %s for a %s monitor", (name, type, expected) => {
    expect(initialSetting(name, { type, notificationIDList: {} })).toEqual(expected);
});

const translate = (key: string, values: Array<string>) => [key, ...values].join(" ");
const times = [
    { hours: 2, minutes: 0 },
    { hours: 3, minutes: 0 },
];
const messages = (schedule: Parameters<typeof findUnreadableSchedule>[0], hasUnreadableTimes = false) =>
    findUnreadableSchedule(schedule, hasUnreadableTimes, translate).map(({ message }) => message);

test("an unknown strategy is named until another one is chosen", () => {
    expect(messages({ strategy: "someday" })).toEqual(["unreadableStrategy someday"]);
    expect(messages({ strategy: "manual" })).toEqual([]);
    expect(messages({})).toEqual([]);
});

test("a strategy that is no text is named too, and nothing breaks on it", () => {
    const strategy = { 0: 114, 1: 101 };
    expect(messages({ strategy, timeRange: null, dateRange: ["x", null] }, true)).toEqual([
        "unreadableStrategy [object Object]",
        "unreadableDate startDateTime x",
    ]);
});

test("unreadable times are named only where the strategy uses them, until they are set", () => {
    expect(messages({ strategy: "recurring-weekday", timeRange: null }, true)).toEqual(["unreadableTimes"]);
    expect(messages({ strategy: "recurring-weekday", timeRange: times }, true)).toEqual([]);
    expect(messages({ strategy: "single", timeRange: null }, true)).toEqual([]);
    // The user emptied the field.
    expect(messages({ strategy: "recurring-weekday", timeRange: null })).toEqual([]);
});

test.each([
    [[null, "", undefined], []],
    [["2027-01-31 10:00:00", "2027-01-31T10:00"], []],
    [["31.01.2027", null], ["startDateTime"]],
    [["2027-01-31 10:00:00", "not a date"], ["endDateTime"]],
    [
        ["x", "y"],
        ["startDateTime", "endDateTime"],
    ],
    [undefined, []],
])("the unreadable dates of %p are %p, until they are removed", (dateRange, labels) => {
    const find = (strategy: string) => findUnreadableSchedule({ dateRange, strategy }, false, translate);
    expect(find("single").map(({ label, remove }) => [label, remove])).toEqual(labels.map((label) => [label, null]));
    const found = find("cron");
    expect(found.map(({ label }) => label)).toEqual(labels);
    for (const { label, message, remove } of found) {
        const index = label === "startDateTime" ? 0 : 1;
        expect(message).toBe(`unreadableDate ${label} ${dateRange?.[index]}`);
        remove?.();
        expect(dateRange?.[index]).toBeNull();
    }
    expect(find("cron")).toEqual([]);
});

test.each([
    ["kafka-producer", "kafkaProducerBrokersRequired"],
    ["rabbitmq", "rabbitmqNodesRequired"],
    ["http", null],
])("a %s monitor without brokers and nodes misses %p", (type, expected) => {
    expect(findMissingList({ type, kafkaProducerBrokers: [], rabbitmqNodes: [] })).toBe(expected);
    expect(findMissingList({ type, kafkaProducerBrokers: ["a:9092"], rabbitmqNodes: ["http://a"] })).toBeNull();
});
