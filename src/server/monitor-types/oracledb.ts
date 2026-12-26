import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import oracledb from "oracledb";
import type { Connection } from "oracledb";
import { CheckError } from "@/server/connection-error";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, errorCode, failed, withConnection, withRemaining } from "@/server/monitor-types/connection";
import { checkQuery, querySettings } from "@/server/monitor-types/database-query";
import type { Answer } from "@/server/monitor-types/database-query";

const NAME = "Oracle";
// The driver repeats the whole connection string in this error.
const INVALID_ADDRESS = "NJS-515";
/** The driver's own mark for an end without a word to the server. */
const IMMEDIATE = 0x40;

const OracleSettings = Schema.Struct({
    ...querySettings,
    basic_auth_user: Schema.NullOr(Schema.String),
    basic_auth_pass: Schema.NullOr(Schema.String),
});

interface Opened {
    connection?: Connection;
}

const disconnect = (connection: Connection | undefined) => connection?._impl?.nscon?.disconnect(IMMEDIATE);

/** The driver only gives a connection once it is made, and cannot be stopped before. One that comes too late is cut. */
const connect = (settings: typeof OracleSettings.Type, opened: Opened) =>
    Effect.tryPromise({
        try: (signal) =>
            oracledb
                .getConnection({
                    connectString: settings.database_connection_string?.trim(),
                    user: settings.basic_auth_user?.trim(),
                    password: settings.basic_auth_pass?.trim(),
                    connectTimeout: Math.max(1, Math.floor(settings.timeout)),
                })
                .then((connection) => {
                    opened.connection = connection;
                    if (signal.aborted) {
                        disconnect(connection);
                    }
                    return connection;
                }),
        catch: failed,
    });

const query = (connection: Connection, text: string, timeoutMs: number) =>
    attempt(() => {
        connection.callTimeout = timeoutMs;
        return connection.execute(text, [], { outFormat: oracledb.OUT_FORMAT_OBJECT });
    }).pipe(
        Effect.map(({ rows, rowsAffected }): Answer => {
            if (Array.isArray(rows)) {
                return { rows, summary: `Rows: ${rows.length}` };
            }
            const summary =
                typeof rowsAffected === "number" ? `Rows affected: ${rowsAffected}` : "Query executed successfully";
            return { rows: undefined, summary };
        })
    );

export const oracledbCheck: MonitorCheck<typeof OracleSettings.Type> = {
    config: OracleSettings,
    check: (settings) =>
        checkQuery(settings, {
            defaultQuery: "SELECT 1 FROM DUAL",
            ask: Effect.fnUntraced(function* (text) {
                const timeoutMs = settings.timeout * 1000;
                const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
                return yield* withConnection(
                    {
                        name: NAME,
                        open: Effect.sync((): Opened => ({})),
                        close: ({ connection }) =>
                            connection === undefined ? Effect.void : attempt(() => connection.close()),
                        cut: ({ connection }) => disconnect(connection),
                    },
                    timeoutMs,
                    (opened) =>
                        Effect.flatMap(connect(settings, opened), (connection) =>
                            withRemaining(NAME, deadline, (remaining) => query(connection, text, remaining))
                        )
                );
            }),
            explain: (error) =>
                errorCode(error) === INVALID_ADDRESS
                    ? new CheckError(
                          `The connection string must have the form host:port/service, without a user name and password (${INVALID_ADDRESS})`
                      )
                    : undefined,
        }),
};
