import * as Effect from "effect/Effect";
import jsonata from "jsonata";
import { CheckError, checkError, Excerpt } from "@/server/connection-error";
import { checkFailed } from "@/server/monitor-types/check";
import type { CheckFailed } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";

/** The value of an expression, or `undefined` if there is none. */
export const evaluateJsonata = (expression: string, data: unknown) =>
    attempt<unknown>(() => jsonata(expression).evaluate(data));

const COMPARISONS = new Map([
    [">", "$number($.value) > $number($.expected)"],
    [">=", "$number($.value) >= $number($.expected)"],
    ["<", "$number($.value) < $number($.expected)"],
    ["<=", "$number($.value) <= $number($.expected)"],
    ["!=", "$.value != $.expected"],
    ["==", "$.value = $.expected"],
    ["contains", "$contains($.value, $.expected)"],
]);

/** The data that a body is JSON of. Any other body counts as it is. */
const parseBody = (data: unknown) =>
    Effect.try({
        try: () => {
            const parsed: unknown = JSON.parse(String(data));
            return parsed;
        },
        catch: checkFailed,
    }).pipe(
        Effect.orElseSucceed(() =>
            (typeof data === "object" || typeof data === "number") && !Buffer.isBuffer(data) ? data : String(data)
        )
    );

/** Says what the query was asked about. The library also throws objects that are not errors. */
const explain =
    (response: unknown) =>
    ({ cause }: CheckFailed) => {
        const text: string | undefined = JSON.stringify(response);
        const shown = text && text.length > 50 ? new Excerpt(text, 100, "… (truncated)") : text;
        const reason =
            Error.isError(cause) || typeof cause !== "object" || cause === null || !("message" in cause)
                ? cause
                : cause.message;
        return checkFailed(checkError`Error evaluating JSON query: ${reason}. Response from server was: ${shown}`);
    };

const compare = Effect.fnUntraced(function* (
    response: unknown,
    operator: string,
    expectedValue: { toString(): string }
) {
    if (response === null || response === undefined) {
        return yield* checkFailed(
            new CheckError("Empty or undefined response. Check query syntax and response structure")
        );
    }
    if (Array.isArray(response)) {
        const text = JSON.stringify(response);
        const shown = text.length > 25 ? new Excerpt(text, 25, "...]") : text;
        return yield* checkFailed(
            checkError`JSON query returned the array ${shown}, but a primitive value is required. Modify your query to return a single value via [0] to get the first element or use an aggregation like $count(), $sum() or $boolean().`
        );
    }
    if (typeof response === "object" || typeof response === "function") {
        return yield* checkFailed(
            checkError`The post-JSON query evaluated response from the server is of type ${typeof response}, which cannot be directly compared to the expected value`
        );
    }
    const comparison = COMPARISONS.get(operator);
    if (comparison === undefined) {
        return yield* checkFailed(checkError`Invalid condition ${operator}`);
    }
    const status = yield* attempt<unknown>(() =>
        jsonata(comparison).evaluate({ value: String(response), expected: expectedValue.toString() })
    );
    return status === undefined
        ? yield* checkFailed(
              new CheckError(
                  "Query evaluation returned undefined. Check query syntax and the structure of the response data"
              )
          )
        : Boolean(status);
});

/** Compares a value in the data with what the owner expects. */
export const evaluateJsonQuery = Effect.fnUntraced(function* (
    data: unknown,
    jsonPath: string,
    jsonPathOperator: string,
    expectedValue: { toString(): string }
) {
    if (data === undefined) {
        return yield* checkFailed(new TypeError("Cannot evaluate a JSON query without response data"));
    }
    const body = yield* parseBody(data);
    const response = jsonPath ? yield* Effect.mapError(evaluateJsonata(jsonPath, body), explain(body)) : body;
    const status = yield* Effect.mapError(compare(response, jsonPathOperator, expectedValue), explain(response));
    return { status, response };
});
