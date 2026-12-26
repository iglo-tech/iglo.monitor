import { describe, test, expect } from "bun:test";
import * as Result from "effect/Result";
import { CheckError } from "@/server/connection-error";
import { ConditionExpressionGroup, ConditionExpression, LOGICAL } from "@/server/monitor-conditions/expression";
import { evaluateConditions, evaluateExpressionGroup } from "@/server/monitor-conditions/evaluator";

describe("Expression Evaluator", () => {
    test("one condition decides alone", () => {
        const group = new ConditionExpressionGroup([new ConditionExpression("record", "contains", "mx1.example.com")]);
        expect(evaluateExpressionGroup(group, { record: "mx1.example.com" })).toBe(true);
        expect(evaluateExpressionGroup(group, { record: "mx2.example.com" })).toBe(false);
    });

    test("evaluateExpressionGroup() with AND logic requires all conditions to be true", () => {
        const group = new ConditionExpressionGroup([
            new ConditionExpression("record", "contains", "mx1."),
            new ConditionExpression("record", "contains", "example.com", LOGICAL.AND),
        ]);
        expect(evaluateExpressionGroup(group, { record: "mx1.example.com" })).toBe(true);
        expect(evaluateExpressionGroup(group, { record: "mx1." })).toBe(false);
        expect(evaluateExpressionGroup(group, { record: "example.com" })).toBe(false);
    });

    test("evaluateExpressionGroup() with OR logic requires at least one condition to be true", () => {
        const group = new ConditionExpressionGroup([
            new ConditionExpression("record", "contains", "example.com"),
            new ConditionExpression("record", "contains", "example.org", LOGICAL.OR),
        ]);
        expect(evaluateExpressionGroup(group, { record: "example.com" })).toBe(true);
        expect(evaluateExpressionGroup(group, { record: "example.org" })).toBe(true);
        expect(evaluateExpressionGroup(group, { record: "example.net" })).toBe(false);
    });

    test("evaluateExpressionGroup() evaluates nested groups correctly", () => {
        const group = new ConditionExpressionGroup([
            new ConditionExpression("record", "contains", "mx1."),
            new ConditionExpressionGroup([
                new ConditionExpression("record", "contains", "example.com"),
                new ConditionExpression("record", "contains", "example.org", LOGICAL.OR),
            ]),
        ]);
        expect(evaluateExpressionGroup(group, { record: "mx1." })).toBe(false);
        expect(evaluateExpressionGroup(group, { record: "mx1.example.com" })).toBe(true);
        expect(evaluateExpressionGroup(group, { record: "mx1.example.org" })).toBe(true);
        expect(evaluateExpressionGroup(group, { record: "example.com" })).toBe(false);
        expect(evaluateExpressionGroup(group, { record: "example.org" })).toBe(false);
        expect(evaluateExpressionGroup(group, { record: "mx1.example.net" })).toBe(false);
    });

    test.each<[string, ConditionExpressionGroup, string]>([
        [
            "an unknown operator",
            new ConditionExpressionGroup([new ConditionExpression("record", "resembles", "a")]),
            "Unexpected expression operator ID 'resembles'. Expected one of [equals,not_equals,contains,not_contains," +
                "starts_with,not_starts_with,ends_with,not_ends_with,num_equals,num_not_equals,lt,gt,lte,gte]",
        ],
        [
            "a variable that the check does not have",
            new ConditionExpressionGroup([new ConditionExpression("toString", "equals", "a")]),
            "Variable missing in context: toString",
        ],
        [
            "an empty group",
            new ConditionExpressionGroup([new ConditionExpressionGroup()]),
            "ConditionExpressionGroup must contain at least one child.",
        ],
        [
            "an error after a condition that already decides",
            new ConditionExpressionGroup([
                new ConditionExpression("record", "equals", "a"),
                new ConditionExpression("missing", "equals", "a", LOGICAL.OR),
            ]),
            "Variable missing in context: missing",
        ],
    ])("%s is a failure, and an error for the types that are not effects", (_name, group, message) => {
        const failure = Result.flip(evaluateConditions(group, { record: "a" }));
        const error = Result.getOrThrow(failure);
        expect(error).toBeInstanceOf(CheckError);
        expect(error.message).toBe(message);
        expect(() => evaluateExpressionGroup(group, { record: "a" })).toThrow(message);
    });
});
