import { test, expect } from "bun:test";
import { ConditionExpressionGroup, ConditionExpression } from "@/server/monitor-conditions/expression";

const contains = (value: string) => new ConditionExpression("record", "contains", value);
const equals = (andOr: "and" | "or") => new ConditionExpression("record", "equals", "a", andOr);

test("Test ConditionExpressionGroup.fromMonitor", () => {
    const monitor = {
        conditions: JSON.stringify([
            {
                type: "expression",
                andOr: "and",
                operator: "contains",
                value: "foo",
                variable: "record",
            },
            {
                type: "group",
                andOr: "and",
                children: [
                    {
                        type: "expression",
                        andOr: "and",
                        operator: "contains",
                        value: "bar",
                        variable: "record",
                    },
                    {
                        type: "group",
                        andOr: "and",
                        children: [
                            {
                                type: "expression",
                                andOr: "and",
                                operator: "contains",
                                value: "car",
                                variable: "record",
                            },
                        ],
                    },
                ],
            },
        ]),
    };
    expect(ConditionExpressionGroup.fromMonitor(monitor)).toStrictEqual(
        new ConditionExpressionGroup([
            contains("foo"),
            new ConditionExpressionGroup([contains("bar"), new ConditionExpressionGroup([contains("car")])]),
        ])
    );
});

test.each([undefined, null, "", "null", "[]"])("a monitor with the conditions %p has none", (conditions) => {
    expect(ConditionExpressionGroup.fromMonitor({ conditions })).toBeNull();
});

test("only 'or' is not 'and', and entries of an unknown type are ignored", () => {
    const entry = { type: "expression", variable: "record", operator: "equals", value: "a" };
    const conditions = JSON.stringify([
        { ...entry, andOr: "or" },
        { ...entry, andOr: "xor" },
        entry,
        { ...entry, type: "comment" },
        {},
    ]);
    expect(ConditionExpressionGroup.fromMonitor({ conditions })).toStrictEqual(
        new ConditionExpressionGroup([equals("or"), equals("and"), equals("and")])
    );
});

test.each(["{", "{}", "5", "[null]", '[{"type":"group"}]', '[{"type":"group","children":{}}]'])(
    "the conditions %p are refused instead of ignored",
    (conditions) => {
        expect(() => ConditionExpressionGroup.fromMonitor({ conditions })).toThrow();
    }
);
