import { CheckError, checkError, Excerpt } from "@/server/connection-error";
import jsonata from "jsonata";

export async function evaluateJsonata(expression: string, data: unknown) {
    return await jsonata(expression).evaluate(data);
}

export async function evaluateJsonQuery(
    data: unknown,
    jsonPath: string,
    jsonPathOperator: string,
    expectedValue: { toString(): string }
): Promise<{ status: boolean; response: unknown }> {
    if (data === undefined) {
        throw new TypeError("Cannot evaluate a JSON query without response data");
    }

    let response: unknown;
    try {
        response = JSON.parse(String(data));
    } catch {
        response =
            (typeof data === "object" || typeof data === "number") && !Buffer.isBuffer(data) ? data : String(data);
    }

    try {
        response = jsonPath ? await jsonata(jsonPath).evaluate(response) : response;
        if (response === null || response === undefined) {
            throw new CheckError("Empty or undefined response. Check query syntax and response structure");
        }

        if (Array.isArray(response)) {
            const responseStr = JSON.stringify(response);
            const shown = responseStr.length > 25 ? new Excerpt(responseStr, 25, "...]") : responseStr;
            throw checkError`JSON query returned the array ${shown}, but a primitive value is required. Modify your query to return a single value via [0] to get the first element or use an aggregation like $count(), $sum() or $boolean().`;
        }

        if (typeof response === "object" || response instanceof Date || typeof response === "function") {
            throw checkError`The post-JSON query evaluated response from the server is of type ${typeof response}, which cannot be directly compared to the expected value`;
        }

        let jsonQueryExpression;
        switch (jsonPathOperator) {
            case ">":
            case ">=":
            case "<":
            case "<=":
                jsonQueryExpression = `$number($.value) ${jsonPathOperator} $number($.expected)`;
                break;
            case "!=":
                jsonQueryExpression = "$.value != $.expected";
                break;
            case "==":
                jsonQueryExpression = "$.value = $.expected";
                break;
            case "contains":
                jsonQueryExpression = "$contains($.value, $.expected)";
                break;
            default:
                throw checkError`Invalid condition ${jsonPathOperator}`;
        }

        const expression = jsonata(jsonQueryExpression);
        const status = await expression.evaluate({ value: String(response), expected: expectedValue.toString() });
        if (status === undefined) {
            throw new CheckError(
                "Query evaluation returned undefined. Check query syntax and the structure of the response data"
            );
        }

        return { status, response };
    } catch (err) {
        const text = JSON.stringify(response);
        const shown = text && text.length > 50 ? new Excerpt(text, 100, "… (truncated)") : text;
        const reason =
            err instanceof Error || typeof err !== "object" || err === null || !("message" in err) ? err : err.message;
        throw checkError`Error evaluating JSON query: ${reason}. Response from server was: ${shown}`;
    }
}
