import * as Schema from "effect/Schema";

export const LOGICAL = { AND: "and", OR: "or" } as const;

type Logical = (typeof LOGICAL)[keyof typeof LOGICAL];

/** The stored parts are not checked here: the evaluation says which operator or variable is unknown. */
export class ConditionExpression {
    constructor(
        readonly variable: unknown,
        readonly operator: unknown,
        readonly value: unknown,
        /** How the result is joined with that of the entries before it. */
        readonly andOr: Logical = LOGICAL.AND
    ) {}
}

export type Condition = ConditionExpression | ConditionExpressionGroup;

const decodeConditions = Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Unknown)));

/** Entries of an unknown type are ignored. */
function readConditions(stored: unknown): Array<Condition> {
    return decodeConditions(stored).flatMap(
        ({ type, variable, operator, value, children, andOr }): Array<Condition> => {
            const joined = andOr === LOGICAL.OR ? LOGICAL.OR : LOGICAL.AND;
            if (type === "group") {
                return [new ConditionExpressionGroup(readConditions(children), joined)];
            }
            return type === "expression" ? [new ConditionExpression(variable, operator, value, joined)] : [];
        }
    );
}

export class ConditionExpressionGroup {
    constructor(
        readonly children: ReadonlyArray<Condition> = [],
        /** How the result is joined with that of the entries before it. */
        readonly andOr: Logical = LOGICAL.AND
    ) {}

    /** The conditions of a monitor, or null if it has none. */
    static fromMonitor(monitor: { readonly conditions?: unknown }) {
        // Old versions could store null, or no text.
        const stored: unknown = JSON.parse(String(monitor.conditions || "null")) ?? [];
        return Array.isArray(stored) && stored.length === 0
            ? null
            : new ConditionExpressionGroup(readConditions(stored));
    }
}
