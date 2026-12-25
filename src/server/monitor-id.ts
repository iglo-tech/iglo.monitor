import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/**
 * A monitor ID that a client sent as a number or as text. SQLite keeps larger integers than JavaScript, so an ID beyond
 * the safe ones would be rounded to the ID of another monitor.
 */
export const MonitorID = Schema.Union([
    PositiveInt,
    Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)).pipe(
        Schema.decodeTo(PositiveInt, SchemaTransformation.numberFromString)
    ),
]);

/** An ID that is only compared by SQLite, for which "5" is the same as 5. `null` is the ID of nothing. */
export const SentID = Schema.NullOr(Schema.Union([Schema.Number, Schema.String]));
