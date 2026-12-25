import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { logModule } from "@/server/services/logging";
import type { Sqlite } from "@/server/services/sqlite";

const AnyRow = Schema.Record(Schema.String, Schema.Unknown);

/**
 * Reads the named columns of a table, so that no column of another program gets out. Only `id` is checked. The other
 * values are `unknown`, because an imported database can hold anything there: who needs one checks it and names it.
 */
export function storedTable<const Column extends string>(table: string, columns: ReadonlyArray<Column>) {
    const decode = Schema.decodeUnknownEffect(
        Schema.StructWithRest(Schema.Struct({ id: Schema.Int }), [
            Schema.Record(Schema.Literals(columns), Schema.Unknown),
        ])
    );
    const names = ["id", ...columns].map((name) => `"${name}"`).join(", ");

    const select = (limit: string) =>
        Effect.fnUntraced(function* (sqlite: Sqlite["Service"], condition = "TRUE", params: Array<unknown> = []) {
            const stored = yield* sqlite.getAll(
                AnyRow,
                `SELECT ${names} FROM "${table}" WHERE ${condition} ORDER BY id${limit}`,
                params
            );
            const [rows, errors] = yield* Effect.partition(stored, (row) => decode(row));
            yield* Effect.forEach(
                errors,
                (error) =>
                    Effect.logError(`A row of ${table} is left out, because its ID cannot be read: ${error.message}`),
                { discard: true }
            ).pipe(Effect.annotateLogs(logModule("db")));
            return rows;
        });
    const selectFirst = select(" LIMIT 1");

    return {
        /** The rows in the order of their IDs. One that cannot be read is logged and left out. */
        find: select(""),
        /** The first row. If that one cannot be read it is logged and nothing is found, never the row after it. */
        findFirst: (sqlite: Sqlite["Service"], condition?: string, params?: Array<unknown>) =>
            Effect.map(selectFirst(sqlite, condition, params), (rows) => rows.at(0)),
    };
}

/** The ID that an `INSERT` with `RETURNING id` reports. */
export const IdRow = Schema.Struct({ id: Schema.Int });

/** A row that only shows that it exists. */
export const FoundRow = Schema.Struct({ found: Schema.Literal(1) });

/**
 * Whether a statement with `RETURNING 1 AS found`, or a `SELECT 1 AS found`, found a row. It does not read the ID, which
 * can be too large for JavaScript in an imported row.
 */
export const findsRow = (sqlite: Sqlite["Service"], sql: string, params: Array<unknown>) =>
    Effect.map(sqlite.query(FoundRow, sql, params), (rows) => rows.length > 0);
