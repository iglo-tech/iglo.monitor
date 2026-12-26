import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Socket } from "node:net";
import mysql from "mysql2";
import type { Connection, Query } from "mysql2";
import { CheckError } from "@/server/connection-error";
import type { CheckFailed, MonitorCheck } from "@/server/monitor-types/check";
import { errorCode, failed, withConnection } from "@/server/monitor-types/connection";
import { checkQuery, querySettings } from "@/server/monitor-types/database-query";
import type { Answer } from "@/server/monitor-types/database-query";
import { MYSQL_OPTIONS } from "@/server/monitor-types/mysql-options";
import { logModule } from "@/server/services/logging";

const fullLoginNeedsTls =
    "The server asks for a full login, which needs TLS or the public key of the server. " +
    "This can start after a restart of the MySQL server. A wrong password also leads here. " +
    "The safe way is TLS with a verified certificate. For the connection string, see " +
    "https://github.com/iglo-tech/iglo.monitor/blob/main/docs/operations.md#mysql-logins";

// These errors of the MySQL client name the option and the type of its value, never the value.
const refusedOption = /^(?:The `(?:allowPublicKeyRetrieval|enableCleartextPlugin)` option|maxAllowedPacket) must be a /;

const addressOptions = ["user", "password", "host", "port", "database"];

function isJson(text: string) {
    try {
        JSON.parse(text);
        return true;
    } catch {
        return false;
    }
}

/**
 * What is wrong with a connection string whose query part sets what belongs in its address, or is itself a part of the
 * address. The MySQL client ignores these options, so the check would fail later with a misleading error, or check
 * another server or database. The same for TLS settings that are cut or malformed, which the client repeats in its
 * error. The text names options, never their values.
 */
function describeRefusal(address: string) {
    if (!URL.canParse(address)) {
        return undefined;
    }
    const { searchParams, username } = new URL(address);
    const query = address.slice(address.indexOf("?") + 1);
    const hasLoginInQuery = searchParams.size > 0 && username === "" && query.includes("@");
    if (hasLoginInQuery || Array.from(searchParams.keys()).some((name) => name.includes("@"))) {
        return (
            'The connection string has an "@" after a "?". ' +
            "Special characters in the user name and password must be percent-encoded, such as %3F for a question mark. " +
            'An "@" in the value of an option must be written as %40.'
        );
    }
    // The client uses the first one of several.
    const tls = searchParams.get("ssl") ?? "";
    if (/^\s*[{["]/.test(tls) && !isJson(tls)) {
        return (
            'The "ssl" option of the connection string is not valid JSON, which needs double quotes. ' +
            "Special characters in it must be percent-encoded, such as %26 for & and %23 for #."
        );
    }
    const misplaced = addressOptions.filter((name) => searchParams.has(name));
    return misplaced.length > 0
        ? `The connection string sets ${misplaced.join(", ")} after the "?". ` +
              "Login details, host, port and database belong in the address itself: mysql://host:port/database, with user:password@ before the host"
        : undefined;
}

/**
 * The address without the options that the client does not know. The client prints their names, and a name can be a
 * part of a value with an "&" that is not encoded.
 */
const withoutUnknownOptions = Effect.fnUntraced(function* (text: string) {
    if (!URL.canParse(text)) {
        return text;
    }
    const address = new URL(text);
    const unknown = Array.from(address.searchParams.keys()).filter((name) => !MYSQL_OPTIONS.has(name));
    if (unknown.length === 0) {
        return text;
    }
    unknown.forEach((name) => address.searchParams.delete(name));
    const misspelled = Array.from(MYSQL_OPTIONS).filter((option) =>
        unknown.some((name) => name.toLowerCase() === option.toLowerCase())
    );
    const hint = misspelled.length > 0 ? ` Capital letters matter in: ${misspelled.join(", ")}.` : "";
    yield* Effect.logWarning(
        `Options in the connection string that the MySQL client does not know: ${unknown.length}.${hint}`
    ).pipe(Effect.annotateLogs(logModule("mysql")));
    return address.href;
});

const MysqlSettings = Schema.Struct({
    ...querySettings,
    // It has the column of another type for backwards compatibility.
    radius_password: Schema.NullOr(Schema.String),
});

const open = Effect.fnUntraced(function* (address: string, password: string | null, timeoutMs: number) {
    const refusal = describeRefusal(address);
    if (refusal !== undefined) {
        return yield* failed(new CheckError(refusal));
    }
    const uri = yield* withoutUnknownOptions(address);
    return yield* Effect.try({
        try: () => {
            const connection = mysql.createConnection({
                uri,
                password: password ?? undefined,
                connectTimeout: timeoutMs,
            });
            // The driver also reports an error here that the query has already failed with.
            connection.on("error", () => {});
            return connection;
        },
        catch: failed,
    });
});

/** Not a part of the public types. The driver replaces it when it starts TLS. */
const streamOf = ({ stream }: Connection & { readonly stream?: Socket }) => stream;

/** Not a part of the public types. The driver leaves the timer running when the connection ends during the query. */
const timerOf = ({ queryTimeout }: Query & { readonly queryTimeout?: NodeJS.Timeout | null }) => queryTimeout;

const query = (connection: Connection, sql: string, timeoutMs: number) => {
    let command: Query | undefined;
    return Effect.callback<Answer, CheckFailed>((resume) => {
        connection.on("error", (error) => resume(Effect.fail(failed(error))));
        command = connection.query({ sql, timeout: timeoutMs }, (error, result) => {
            if (error) {
                if (errorCode(error) === "PROTOCOL_SEQUENCE_TIMEOUT") {
                    // The driver would only say goodbye after the answer to the query.
                    streamOf(connection)?.destroy();
                }
                resume(Effect.fail(failed(error)));
            } else if (Array.isArray(result)) {
                resume(Effect.succeed({ rows: result, summary: `Rows: ${result.length}` }));
            } else {
                const summary = `No Error, but the result is not an array. Type: ${typeof result}`;
                resume(Effect.succeed({ rows: undefined, summary }));
            }
        });
    }).pipe(Effect.ensuring(Effect.sync(() => clearTimeout((command && timerOf(command)) ?? undefined))));
};

/** Sends the goodbye, and does not wait for the server to close its side. */
const close = (connection: Connection) =>
    Effect.callback<void>((resume) => {
        if (streamOf(connection)?.destroyed) {
            resume(Effect.void);
            return;
        }
        // The driver calls back just before it writes.
        connection.end(() => process.nextTick(() => streamOf(connection)?.end(() => resume(Effect.void))));
    });

/** The text for an error of the driver that would mislead, or that repeats no value of the connection string. */
function explain(error: unknown) {
    if (errorCode(error) === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") {
        return new CheckError(fullLoginNeedsTls);
    }
    const message = error instanceof TypeError ? error.message : "";
    if (refusedOption.test(message)) {
        return new CheckError(message);
    }
    if (message.startsWith("Unknown SSL profile")) {
        return new CheckError(
            'The "ssl" option of the connection string names an unknown profile. ' +
                "TLS settings must be JSON with double quotes."
        );
    }
    return message.startsWith("Unknown charset")
        ? new CheckError('The "charset" option of the connection string names an unknown character set.')
        : undefined;
}

export const mysqlCheck: MonitorCheck<typeof MysqlSettings.Type> = {
    config: MysqlSettings,
    check: (settings) => {
        const timeoutMs = settings.timeout * 1000;
        return checkQuery(settings, {
            defaultQuery: "SELECT 1",
            ask: (sql) =>
                withConnection(
                    {
                        name: "MySQL",
                        open: open(settings.database_connection_string ?? "", settings.radius_password, timeoutMs),
                        close,
                        cut: (connection) => streamOf(connection)?.destroy(),
                    },
                    timeoutMs,
                    (connection) => query(connection, sql, timeoutMs)
                ),
            explain,
        });
    },
};
