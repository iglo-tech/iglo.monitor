import * as Result from "effect/Result";
import { CheckError, checkError } from "@/server/connection-error";
import { ConditionExpression, LOGICAL } from "@/server/monitor-conditions/expression";
import type { Condition, ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { operatorMap } from "@/server/monitor-conditions/operators";
import type { ConditionValue } from "@/server/monitor-conditions/operators";

/** What a check found, by the name of the variable. */
type Context = Readonly<Record<string, ConditionValue>>;

function evaluateExpression(expression: ConditionExpression, context: Context): Result.Result<boolean, CheckError> {
    const operator = operatorMap.get(expression.operator);
    if (operator === undefined) {
        const known = [...operatorMap.keys()].join(",");
        return Result.fail(
            checkError`Unexpected expression operator ID '${expression.operator}'. Expected one of [${known}]`
        );
    }
    const variable = String(expression.variable);
    return Object.hasOwn(context, variable)
        ? Result.succeed(operator.test(context[variable], expression.value))
        : Result.fail(checkError`Variable missing in context: ${variable}`);
}

/** Joins the results from left to right, without a precedence of "and". Fails if a condition cannot be evaluated. */
export const evaluateConditions = (
    group: ConditionExpressionGroup,
    context: Context
): Result.Result<boolean, CheckError> =>
    Result.gen(function* () {
        const [first, ...others] = group.children;
        if (first === undefined) {
            return yield* Result.fail(new CheckError("ConditionExpressionGroup must contain at least one child."));
        }
        let isMet = yield* evaluateChild(first, context);
        for (const child of others) {
            // A condition that cannot be evaluated is an error, also if the result is known without it.
            const isChildMet = yield* evaluateChild(child, context);
            isMet = child.andOr === LOGICAL.OR ? isMet || isChildMet : isMet && isChildMet;
        }
        return isMet;
    });

const evaluateChild = (child: Condition, context: Context) =>
    child instanceof ConditionExpression ? evaluateExpression(child, context) : evaluateConditions(child, context);

/** The same for the monitor types that are not effects yet: it throws the `CheckError`. */
export const evaluateExpressionGroup = (group: ConditionExpressionGroup, context: Context) =>
    Result.getOrThrow(evaluateConditions(group, context));
