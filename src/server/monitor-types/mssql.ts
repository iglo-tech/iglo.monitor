import { MSSQL_SCHEMA, parse } from "@tediousjs/connection-string";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import mssql from "mssql";
import type { Config, ConnectionPool } from "mssql";
import { CheckError, describeConnectionError, secretsOfConnections } from "@/server/connection-error";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, errorCode, failed, withConnection, withRemaining } from "@/server/monitor-types/connection";
import { checkQuery, querySettings } from "@/server/monitor-types/database-query";
import type { Answer } from "@/server/monitor-types/database-query";
import { errorMessage } from "@/server/services/error-message";

const NAME = "MSSQL";

const numberOptions = [
    "Connection Timeout",
    "Request Timeout",
    "ConnectRetryInterval",
    "Max Pool Size",
    "Min Pool Size",
    "Packet Size",
];
const yesNoValues = new Map<string, boolean | string>([
    ["true", true],
    ["yes", true],
    ["1", true],
    ["false", false],
    ["no", false],
    ["0", false],
]);
const encryptValues = new Map([...yesNoValues, ["strict", "strict"], ["mandatory", true], ["optional", false]]);

/** The codes of errors that can come from TLS: a failed connection, and a server that does not offer it. */
const tlsErrorCodes = new Set(["ESOCKET", "EENCRYPT"]);

/**
 * Finds the value that the SQL Server client uses for an option that can have several names, as it is written in the
 * connection string, and its name there.
 */
function findOption(options: ReturnType<typeof parse>, option: string) {
    const key = option.toLowerCase();
    const alias = options.has(key) ? undefined : MSSQL_SCHEMA[key]?.aliases?.find((name) => options.has(name));
    return {
        name: alias?.replaceAll(/\b[a-z]/g, (letter) => letter.toUpperCase()) ?? option,
        value: options.get(alias ?? key) ?? "",
    };
}

// The value goes to the server or into an error, and it can be a piece of a password with a semicolon.
const singleOptions = [
    ["Data Source", "server"],
    ["User ID", "user"],
    ["Initial Catalog", "database"],
] as const;
/** An option as the client splits them: "==" is an equals sign in a name, and a value can be in quotes. */
const OPTION = /((?:[^=]|==)+)=(?!=)\s*(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|\{(?:[^}]|\}\})*\}|[^;]*)[^;]*;?/g;

/** What the connection string names more than once. The client uses one of them without a word. */
function findRepeated(connectionString: string) {
    const names = Array.from(connectionString.matchAll(OPTION), ([, name = ""]) =>
        name
            .replace(/^[\s;]+/, "")
            .trim()
            .toLowerCase()
    );
    return singleOptions.find(([option]) => {
        const key = option.toLowerCase();
        const aliases = new Set([key, ...(MSSQL_SCHEMA[key]?.aliases ?? [])]);
        return names.filter((name) => aliases.has(name)).length > 1;
    })?.[1];
}

/**
 * Why a connection string is refused, or nothing. The SQL Server client would misread some values: it takes any unknown
 * text as "yes", which can turn off the certificate check, and a port that it cannot read as 1433. For this, each value
 * is compared with the configuration that the client makes of it. The client also repeats a wrong number in its error.
 * The texts here name the option, never its value, which may hold a part of a password.
 */
function describeRefusal(connectionString: string, readConfig: () => Config) {
    const options = parse(connectionString);
    const repeated = findRepeated(connectionString);
    if (repeated !== undefined) {
        return (
            `The connection string names the ${repeated} more than once. ` +
            "A value with a semicolon in it, such as a password, must be in quotes."
        );
    }
    for (const option of numberOptions) {
        const { name, value } = findOption(options, option);
        // An empty value counts as not set.
        if (value.trim() !== "" && Number.isNaN(Number.parseInt(value, 10))) {
            return `The option "${name}" of the connection string must be a number. Correct it or remove it.`;
        }
    }

    const config = readConfig();
    const { encrypt, trustServerCertificate, multiSubnetFailover, useUTC, instanceName } = config.options;
    const choices = [
        { option: "TrustServerCertificate", used: trustServerCertificate },
        { option: "MultiSubnetFailover", used: multiSubnetFailover },
        { option: "UseUTC", used: useUTC },
        { option: "Stream", used: config.stream },
        { option: "ParseJSON", used: config.parseJSON },
        { option: "Encrypt", used: encrypt, values: encryptValues, allowed: "true, false or strict" },
    ];
    for (const { option, used, values = yesNoValues, allowed = "true or false" } of choices) {
        const value = findOption(options, option).value.trim().toLowerCase();
        if (value !== "" && values.get(value) !== used) {
            return `The option "${option}" of the connection string must be ${allowed}.`;
        }
    }

    const server = findOption(options, "Data Source");
    const port = /,([^,\\]*)(?:\\[^\\]*)?$/.exec(server.value)?.[1];
    // With an instance name the client asks the server for the port.
    const isPort = Number(port) === config.port && config.port >= 1 && config.port <= 65_535;
    return port !== undefined && !instanceName && !isPort
        ? `The port after the comma in the option "${server.name}" must be a number from 1 to 65535.`
        : undefined;
}

/**
 * The reason to show for an error that is about encryption. It names the option of the connection string that decides
 * about it.
 */
function explain(error: unknown, connectionString: string) {
    const message = errorMessage(error);
    const shown = describeConnectionError(error, secretsOfConnections(connectionString));
    const end = shown.endsWith(".") ? "" : ".";
    // Only an error of the connection is about TLS. The message of a query can hold the same words.
    if (!tlsErrorCodes.has(errorCode(error) ?? "")) {
        return undefined;
    }
    if (message.includes("Server did not negotiate encryption")) {
        return new CheckError(
            "The server does not offer TLS, but the connection must be encrypted, which is the default. " +
                "Only if the server really has no TLS, set Encrypt=false in the connection string."
        );
    }
    const { value } = findOption(parse(connectionString), "Encrypt");
    if (value.trim().toLowerCase() === "strict" && /certificate|TLS|SSL/i.test(message)) {
        const advice =
            "The connection string sets Encrypt=strict, which needs a server that supports it, such as " +
            "SQL Server 2022, with a trusted certificate. Encrypt=true works with every server that has TLS.";
        return new CheckError(["", `${end} ${advice}`], [error]);
    }
    if (/certificate/i.test(message)) {
        const advice =
            "The server's certificate is not trusted. Only if you accept a connection without " +
            "this check, set TrustServerCertificate=true in the connection string.";
        return new CheckError(["", `${end} ${advice}`], [error]);
    }
    return undefined;
}

const MssqlSettings = Schema.Struct(querySettings);

/** The driver first makes a connection to try the login, and then another one for the query. */
interface Opened {
    readonly pool: ConnectionPool;
    /** Closes both, also one that the driver only starts to make afterwards. */
    readonly cut: () => void;
}

const open = Effect.fnUntraced(function* (connectionString: string, timeoutMs: number) {
    const refusal = yield* Effect.try({
        try: () => describeRefusal(connectionString, () => new mssql.ConnectionPool(connectionString).config),
        catch: failed,
    });
    if (refusal !== undefined) {
        return yield* failed(new CheckError(refusal));
    }
    return yield* Effect.try({
        try: (): Opened => {
            const pool = new mssql.ConnectionPool(connectionString);
            const connections = new Set<{ close: () => void }>();
            const stop = new AbortController();
            Object.assign(pool.config, {
                connectionTimeout: timeoutMs,
                requestTimeout: timeoutMs,
                beforeConnect: (connection: { close: () => void }) => {
                    connections.add(connection);
                    if (stop.signal.aborted) {
                        connection.close();
                    }
                },
            });
            // The driver also reports an error here that a call has already failed with.
            pool.on("error", () => {});
            return {
                pool,
                cut: () => {
                    stop.abort();
                    connections.forEach((connection) => connection.close());
                    // Without this, the pool looks for idle connections for another half a minute.
                    pool.close(() => {});
                },
            };
        },
        catch: failed,
    });
});

const query = (pool: ConnectionPool, text: string, timeoutMs: number) =>
    attempt(() => {
        pool.config.requestTimeout = timeoutMs;
        return pool.request().query(text);
    }).pipe(
        Effect.map(({ recordset }): Answer => ({
            rows: recordset,
            summary:
                recordset === undefined
                    ? "No Error, but the result is not an array. Type: undefined"
                    : `Rows: ${recordset.length}`,
        }))
    );

export const mssqlCheck: MonitorCheck<typeof MssqlSettings.Type> = {
    config: MssqlSettings,
    check: (settings) => {
        const connectionString = String(settings.database_connection_string);
        const timeoutMs = settings.timeout * 1000;
        return checkQuery(settings, {
            defaultQuery: "SELECT 1",
            ask: Effect.fnUntraced(function* (text) {
                const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
                return yield* withConnection(
                    {
                        name: NAME,
                        open: open(connectionString, timeoutMs),
                        close: ({ pool }) => attempt(() => pool.close()),
                        cut: ({ cut }) => cut(),
                    },
                    timeoutMs,
                    ({ pool }) =>
                        Effect.andThen(
                            attempt(() => pool.connect()),
                            withRemaining(NAME, deadline, (remaining) => query(pool, text, remaining))
                        )
                );
            }),
            explain: (error) => explain(error, connectionString),
        });
    },
};
