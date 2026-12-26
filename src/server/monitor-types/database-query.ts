import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { UP } from "@/constants";
import { CheckError, checkError, describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { evaluateConditions } from "@/server/monitor-conditions/evaluator";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import type { CheckFindings } from "@/server/monitor-record";
import { CheckFailed } from "@/server/monitor-types/check";
import { failed } from "@/server/monitor-types/connection";

/** The settings of every database whose result can be compared with conditions. */
export const querySettings = {
    database_connection_string: Schema.NullOr(Schema.String),
    database_query: Schema.NullOr(Schema.String),
    conditions: Schema.NullOr(Schema.String),
    timeout: Schema.Number,
    // Each type uses one of them at most. The other can be left from an earlier type, and errors must not show it either.
    basic_auth_pass: Schema.NullOr(Schema.String),
    radius_password: Schema.NullOr(Schema.String),
};

export interface Answer {
    readonly rows: ReadonlyArray<unknown> | undefined;
    /** The message of an up monitor without conditions. */
    readonly summary: string;
}

interface Settings {
    readonly database_connection_string: string | null;
    readonly database_query: string | null;
    readonly conditions: string | null;
    readonly basic_auth_pass: string | null;
    readonly radius_password: string | null;
}

interface Question {
    readonly defaultQuery: string;
    readonly ask: (query: string) => Effect.Effect<Answer, CheckFailed, Scope.Scope>;
    /** The text for an error that the driver does not explain well. */
    readonly explain?: (error: unknown, reason: string) => string | undefined;
}

/** The only value of a result. */
function singleValue(rows: ReadonlyArray<unknown> | undefined): Effect.Effect<unknown, CheckFailed> {
    const [row, ...others] = rows ?? [];
    if (row === undefined) {
        return Effect.fail(failed(new CheckError("Query returned no results")));
    }
    if (others.length > 0) {
        return Effect.fail(failed(new CheckError("Multiple values were found, expected only one value")));
    }
    const values: ReadonlyArray<unknown> = typeof row === "object" && row !== null ? Object.values(row) : [];
    const [value, ...rest] = values;
    return rest.length > 0
        ? Effect.fail(failed(new CheckError("Multiple columns were found, expected only one value")))
        : Effect.succeed(value);
}

/** Sends the query of a monitor, and compares the result with its conditions if it has any. */
export const checkQuery = Effect.fnUntraced(function* (
    settings: Settings,
    { defaultQuery, ask, explain }: Question
): Effect.fn.Return<CheckFindings, CheckFailed, Scope.Scope> {
    const { database_query, conditions } = settings;
    const query = database_query === null || database_query.trim() === "" ? defaultQuery : database_query;
    const group = yield* Effect.try({ try: () => ConditionExpressionGroup.fromMonitor({ conditions }), catch: failed });

    const start = yield* Clock.currentTimeMillis;
    const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - start);
    const judge = Effect.fnUntraced(function* () {
        const { rows, summary } = yield* ask(query);
        if (group === null) {
            return { isMet: true, value: undefined, msg: summary };
        }
        const value = yield* singleValue(rows);
        const isMet = yield* Effect.fromResult(evaluateConditions(group, { result: String(value) })).pipe(
            Effect.mapError(failed)
        );
        return { isMet, value, msg: "Query did meet specified conditions" };
    });

    const { isMet, value, msg } = yield* judge().pipe(
        Effect.catchTag("CheckFailed", ({ cause }) =>
            Effect.flatMap(elapsed, (ping) => {
                const secrets = secretsOfMonitor({
                    databaseConnectionString: settings.database_connection_string,
                    basic_auth_pass: settings.basic_auth_pass,
                    radiusPassword: settings.radius_password,
                });
                const reason = describeConnectionError(cause, secrets);
                const error = new CheckError(`Database connection/query failed: ${explain?.(cause, reason) ?? reason}`);
                return Effect.fail(new CheckFailed({ message: error.message, cause: error, findings: { ping } }));
            })
        )
    );
    const ping = yield* elapsed;
    if (!isMet) {
        const error = checkError`Query result did not meet the specified conditions (${value})`;
        return yield* new CheckFailed({ message: error.message, cause: error, findings: { ping } });
    }
    return { status: UP, msg, ping };
});
