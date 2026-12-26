import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { evaluateJsonata, evaluateJsonQuery } from "@/server/json-query";

const body = JSON.stringify({
    state: "ready",
    count: 3,
    list: [1, 2],
    services: [
        { name: "api", up: true },
        { name: "db", up: false },
    ],
});

describe("evaluateJsonQuery()", () => {
    test.each([
        ["count", "==", "3", { status: true, response: 3 }],
        ["count", ">", "3", { status: false, response: 3 }],
        ["$count(services[up])", "<=", "1", { status: true, response: 1 }],
        ["services[name='db'].up", "==", "false", { status: true, response: false }],
        ["services[0].name", "!=", "db", { status: true, response: "api" }],
        ["$join(services.name, ',')", "contains", "db", { status: true, response: "api,db" }],
        ["$fromMillis(0, '[Y0001]-[M01]-[D01]')", "==", "1970-01-01", { status: true, response: "1970-01-01" }],
        ["", "contains", "ready", { status: true, response: "plain ready text" }],
    ])("evaluates %p %s %p", async (path, operator, expected, result) => {
        const data = path ? body : "plain ready text";
        expect(await Effect.runPromise(evaluateJsonQuery(data, path, operator, expected))).toEqual(result);
    });

    test.each([
        ["missing", "Empty or undefined response. Check query syntax and response structure"],
        ["$split(state, missing)", "Empty or undefined response. Check query syntax and response structure"],
        ["list", "JSON query returned the array [1,2], but a primitive value is required."],
        ["[1..20]", "JSON query returned the array [1,2,3,4,5,6,7,8,9,10,11,...], but"],
        ["services[0]", "response from the server is of type object"],
        ["services[", 'Expected "]" before end of expression'],
        ["$sum(state)", 'Argument 1 of function "sum" must be an array of "numbers"'],
        ["$nope()", "Attempted to invoke a non-function"],
    ])("explains why %p fails", async (path, message) => {
        const failure = String((await Effect.runPromise(Effect.flip(evaluateJsonQuery(body, path, "==", "1")))).cause);
        expect(failure).toStartWith("Error: Error evaluating JSON query: ");
        expect(failure).toContain(message);
    });
});

test("evaluateJsonQuery() reads a buffer as text", async () => {
    const result = await Effect.runPromise(evaluateJsonQuery(Buffer.from("plain text"), "", "==", "plain text"));
    expect(result).toEqual({ status: true, response: "plain text" });
});

test("evaluateJsonata() returns the value of the expression, or undefined", async () => {
    expect(await Effect.runPromise(evaluateJsonata("services.name", JSON.parse(body)))).toEqual(
        expect.arrayContaining(["api", "db"])
    );
    expect(await Effect.runPromise(evaluateJsonata("missing", JSON.parse(body)))).toBeUndefined();
});
