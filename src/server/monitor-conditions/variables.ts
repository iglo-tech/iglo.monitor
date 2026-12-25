// @ts-nocheck
import type { ConditionOperator } from "@/server/monitor-conditions/operators";

/**
 * Represents a variable used in a condition and the set of operators that can be applied to this variable.
 *
 * A `ConditionVariable` holds the ID of the variable and a list of operators that define how this variable can be evaluated
 * in conditions. For example, if the variable is a request body or a specific field in a request, the operators can include
 * operations such as equality checks, comparisons, or other custom evaluations.
 */
class ConditionVariable {
    /**
     * @type {string}
     */
    id: string;

    /**
     * @type {import("@/server/monitor-conditions/operators").ConditionOperator[]}
     */
    operators: ConditionOperator[];

    /**
     * @param {string} id ID of variable
     * @param {import("@/server/monitor-conditions/operators").ConditionOperator[]} operators Operators the condition supports
     */
    constructor(id, operators: ConditionOperator[] = []) {
        this.id = id;
        this.operators = operators;
    }
}

export { ConditionVariable };
