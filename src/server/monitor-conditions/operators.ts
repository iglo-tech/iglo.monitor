export type ConditionValue = string | number | ReadonlyArray<string>;

export interface ConditionOperator {
    readonly id: string;
    readonly caption: string;
    /** Compares the value that a check found with the one in the condition. */
    readonly test: (found: ConditionValue, value: unknown) => boolean;
}

export const OP_STR_EQUALS = "equals";
export const OP_STR_NOT_EQUALS = "not_equals";
export const OP_CONTAINS = "contains";
export const OP_NOT_CONTAINS = "not_contains";
export const OP_STARTS_WITH = "starts_with";
export const OP_NOT_STARTS_WITH = "not_starts_with";
export const OP_ENDS_WITH = "ends_with";
export const OP_NOT_ENDS_WITH = "not_ends_with";
export const OP_NUM_EQUALS = "num_equals";
export const OP_NUM_NOT_EQUALS = "num_not_equals";
export const OP_LT = "lt";
export const OP_GT = "gt";
export const OP_LTE = "lte";
export const OP_GTE = "gte";

type Test = ConditionOperator["test"];

const not =
    (test: Test): Test =>
    (found, value) =>
        !test(found, value);

const equals: Test = (found, value) => found === value;
const contains: Test = (found, value) =>
    typeof found === "object" ? found.some((item) => item === value) : found.toString().includes(String(value));
const startsWith: Test = (found, value) => found.toString().startsWith(String(value));
const endsWith: Test = (found, value) => found.toString().endsWith(String(value));
const equalsNumber: Test = (found, value) => found === Number(value);

export const defaultStringOperators: ReadonlyArray<ConditionOperator> = [
    { id: OP_STR_EQUALS, caption: "equals", test: equals },
    { id: OP_STR_NOT_EQUALS, caption: "not equals", test: not(equals) },
    { id: OP_CONTAINS, caption: "contains", test: contains },
    { id: OP_NOT_CONTAINS, caption: "not contains", test: not(contains) },
    { id: OP_STARTS_WITH, caption: "starts with", test: startsWith },
    { id: OP_NOT_STARTS_WITH, caption: "not starts with", test: not(startsWith) },
    { id: OP_ENDS_WITH, caption: "ends with", test: endsWith },
    { id: OP_NOT_ENDS_WITH, caption: "not ends with", test: not(endsWith) },
];

export const defaultNumberOperators: ReadonlyArray<ConditionOperator> = [
    { id: OP_NUM_EQUALS, caption: "equals", test: equalsNumber },
    { id: OP_NUM_NOT_EQUALS, caption: "not equals", test: not(equalsNumber) },
    { id: OP_LT, caption: "less than", test: (found, value) => Number(found) < Number(value) },
    { id: OP_GT, caption: "greater than", test: (found, value) => Number(found) > Number(value) },
    { id: OP_LTE, caption: "less than or equal to", test: (found, value) => Number(found) <= Number(value) },
    { id: OP_GTE, caption: "greater than or equal to", test: (found, value) => Number(found) >= Number(value) },
];

export const operatorMap: ReadonlyMap<unknown, ConditionOperator> = new Map(
    [...defaultStringOperators, ...defaultNumberOperators].map((operator) => [operator.id, operator])
);
