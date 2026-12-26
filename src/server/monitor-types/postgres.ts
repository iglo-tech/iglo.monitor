import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import pg from "pg";
import { parse } from "pg-connection-string";
import { UP } from "@/constants";
import { CheckError } from "@/server/connection-error";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, failed, withConnection, withRemaining } from "@/server/monitor-types/connection";

const NAME = "PostgreSQL";

const PostgresSettings = Schema.Struct({
    database_connection_string: Schema.String,
    database_query: Schema.NullOr(Schema.String),
    timeout: Schema.Number,
});

const open = Effect.fnUntraced(function* (address: string, timeoutMs: number) {
    const { ssl, ...options } = yield* Effect.try({ try: () => parse(address), catch: failed });
    if (options.password === "") {
        // The driver would wait forever: https://github.com/brianc/node-postgres/issues/1927
        return yield* failed(new CheckError("Password is undefined."));
    }
    const client = yield* Effect.try({
        try: () =>
            new pg.Client({
                ...options,
                // The parser leaves "true" and "false" as text.
                ...(ssl !== undefined && { ssl: typeof ssl === "string" ? ssl === "true" : ssl }),
                connectionTimeoutMillis: timeoutMs,
                query_timeout: timeoutMs,
            }),
        catch: failed,
    });
    // The driver also reports an error here that a call has already failed with.
    client.on("error", () => {});
    return client;
});

export const postgresCheck: MonitorCheck<typeof PostgresSettings.Type> = {
    config: PostgresSettings,
    check: Effect.fnUntraced(function* ({ database_connection_string, database_query, timeout }) {
        const start = yield* Clock.currentTimeMillis;
        const timeoutMs = timeout * 1000;
        const text = database_query === null || database_query.trim() === "" ? "SELECT 1" : database_query;
        yield* withConnection(
            {
                name: NAME,
                open: open(database_connection_string, timeoutMs),
                close: (client) => attempt(() => client.end()),
                cut: (client) => client.connection.stream.destroy(),
            },
            timeoutMs,
            (client) =>
                Effect.andThen(
                    attempt(() => client.connect()),
                    withRemaining(NAME, start + timeoutMs, (remaining) =>
                        attempt(() => client.query({ text, query_timeout: remaining }))
                    )
                )
        );
        return { status: UP, msg: "", ping: (yield* Clock.currentTimeMillis) - start };
    }),
};
