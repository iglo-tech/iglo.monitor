import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { SQLiteStoreContract } from "@/server/db-migrations";
import { errorMessage } from "@/server/services/error-message";

export class SqliteError extends Schema.TaggedError<SqliteError>()("SqliteError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const toSqliteError = (cause: unknown) => new SqliteError({ message: errorMessage(cause), cause });

/** Access to `kuma.db`. A row that does not match its schema is a defect, so name only columns that the database guarantees. */
export class Sqlite extends Context.Service<
    Sqlite,
    {
        exec(sql: string, params?: Array<unknown>): Effect.Effect<void, SqliteError>;
        getAll<A, I>(
            row: Schema.Codec<A, I>,
            sql: string,
            params?: Array<unknown>
        ): Effect.Effect<ReadonlyArray<A>, SqliteError>;
    }
>()("iglo.monitor/services/Sqlite") {
    /** Interop with the Promise-based store until #110 replaces it. */
    static readonly layerFromStore = (store: Pick<SQLiteStoreContract, "exec" | "getAll">) =>
        Layer.succeed(Sqlite, {
            exec: (sql, params) =>
                Effect.asVoid(Effect.tryPromise({ try: () => store.exec(sql, params), catch: toSqliteError })),
            getAll: (row, sql, params) =>
                Effect.tryPromise({ try: () => store.getAll(sql, params), catch: toSqliteError }).pipe(
                    Effect.flatMap((rows) => Effect.orDie(Schema.decodeUnknownEffect(Schema.Array(row))(rows)))
                ),
        });
}
