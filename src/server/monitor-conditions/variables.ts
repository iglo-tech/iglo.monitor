import type { ConditionOperator } from "@/server/monitor-conditions/operators";

/** A value of a check that a condition can name, and the operators that the form offers for it. */
export class ConditionVariable {
    constructor(
        readonly id: string,
        readonly operators: ReadonlyArray<ConditionOperator> = []
    ) {}
}
