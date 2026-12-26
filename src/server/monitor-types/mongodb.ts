import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Document } from "mongodb";
import {
    MongoClient,
    MongoCompatibilityError,
    MongoNetworkError,
    MongoServerError,
    MongoServerSelectionError,
} from "mongodb";
import { UP } from "@/constants";
import { CheckError, checkError } from "@/server/connection-error";
import { evaluateJsonata } from "@/server/json-query";
import { parseJsonSetting } from "@/server/json-setting";
import type { CheckFailed, MonitorCheck } from "@/server/monitor-types/check";
import { attempt, failed, withConnection, withRemaining } from "@/server/monitor-types/connection";
import { errorMessage } from "@/server/services/error-message";

const NAME = "MongoDB";

const MongodbSettings = Schema.Struct({
    database_connection_string: Schema.NullOr(Schema.String),
    database_query: Schema.NullOr(Schema.String),
    json_path: Schema.NullOr(Schema.String),
    expected_value: Schema.NullOr(Schema.String),
    timeout: Schema.Number,
});

// Version 4 of the driver accepted these options, most of them without an effect.
const REMOVED_OPTIONS = [
    "useNewUrlParser",
    "useUnifiedTopology",
    "keepAlive",
    "sslValidate",
    "sslCA",
    "sslCert",
    "sslKey",
    "sslPass",
    "sslCRL",
    "tlsCertificateFile",
    "logger",
    "loggerLevel",
    "promiseLibrary",
];
// The driver has its own names for these switches.
const SWITCH_NAMES = new Map([
    ["tls/ssl", "tls or ssl"],
    ["writeConcern", "journal, j or fsync"],
    ["rejectUnauthorized", "tlsAllowInvalidCertificates"],
    ["checkServerIdentity", "tlsAllowInvalidHostnames"],
]);

/** The names come from the lists above or from the driver, so that no part of the connection string is repeated. */
function describeRefusal(connectionString: string, reason: string) {
    if (reason.includes("unsupported options")) {
        const removed = REMOVED_OPTIONS.filter((name) => new RegExp(`[?&]${name}=`, "i").test(connectionString));
        return removed.length > 0
            ? `The MongoDB driver no longer supports these options: ${removed.join(", ")}`
            : undefined;
    }
    // The driver refuses unknown options first, so these are names that it knows.
    const [, repeated] = /^URI option "(\w+)" cannot appear more than once/.exec(reason) ?? [];
    if (repeated !== undefined) {
        return `This option appears more than once: ${repeated}`;
    }
    const [, notSwitch] = /^([\w/]+) must be either "true" or "false"$/.exec(reason) ?? [];
    return notSwitch === undefined
        ? undefined
        : `This option must be true or false: ${SWITCH_NAMES.get(notSwitch) ?? notSwitch}`;
}

/** The driver repeats parts of a connection string that it cannot read, so its error is replaced. */
const open = (address: string, timeoutMs: number) =>
    Effect.try({
        try: () =>
            new MongoClient(address, {
                connectTimeoutMS: timeoutMs,
                serverSelectionTimeoutMS: timeoutMs,
                socketTimeoutMS: timeoutMs,
            }),
        catch: (error) => {
            const reason =
                describeRefusal(address, errorMessage(error)) ??
                "It must have the form mongodb://host:port/database, with user:password@ before the host for a login, " +
                    "or mongodb+srv:// without a port, with supported options only. " +
                    "Special characters in the user name and password must be percent-encoded.";
            return failed(new CheckError(`The connection string is not valid. ${reason}`));
        },
    });

/** Errors about the server or the network. The text of any other error can repeat a value of the connection string. */
function isAboutServer(error: unknown) {
    return (
        error instanceof MongoNetworkError ||
        error instanceof MongoServerError ||
        error instanceof MongoCompatibilityError ||
        // A lookup of mongodb+srv://
        (error instanceof Error && "syscall" in error && String(error.syscall).startsWith("query"))
    );
}

/** The code of an error, such as ENOENT. The driver wraps an error in one of its own. */
function codeOf(error: unknown): string | undefined {
    let current = error;
    for (let depth = 0; depth < 2 && current instanceof Error; depth++) {
        if ("code" in current && typeof current.code === "string" && /^[A-Z][A-Z_]+$/.test(current.code)) {
            return current.code;
        }
        current = current.cause;
    }
    return undefined;
}

/** The error to show for a failed connection. One that could repeat an option of the connection string is replaced. */
function describeConnectFailure(client: MongoClient, error: unknown) {
    const cause: unknown = error instanceof MongoServerSelectionError ? (error.cause ?? error) : error;
    const code = codeOf(cause);
    // An error of the network with a code repeats these two.
    const { proxyHost, servername } = client.options;
    const isOwnAddress = code === undefined || (proxyHost === undefined && servername === undefined);
    if (cause instanceof MongoServerSelectionError || (isAboutServer(cause) && isOwnAddress)) {
        return error;
    }
    const suffix = code === undefined ? "" : ` (${code})`;
    if (cause instanceof MongoNetworkError && proxyHost !== undefined) {
        return new CheckError(`Cannot connect to the server through the proxy${suffix}`);
    }
    // The runtime writes this name.
    const [, name] = /^The "options\.(\w+)" property must be /.exec(errorMessage(error)) ?? [];
    const options = name === undefined ? "options" : `option ${name}`;
    return new CheckError(`Cannot connect with the ${options} of the connection string${suffix}`);
}

/**
 * The driver has no way to stop this. If `cut` comes before it knows the servers, it still connects, so it is closed
 * then.
 */
const connect = (client: MongoClient) =>
    Effect.tryPromise({
        try: (signal) => client.connect().then(() => (signal.aborted ? client.close() : undefined)),
        catch: (error) => failed(describeConnectFailure(client, error)),
    });

/**
 * Ends every connection without a word to the server. `close` would tell it that the session has ended, and a silent
 * server keeps that waiting. The topology is not a part of the public types. It does not know a connection whose server
 * has not answered the greeting yet: the driver ends that one at `connectTimeoutMS`.
 */
function cut(client: MongoClient) {
    const { topology }: MongoClient & { readonly topology?: { close: () => void } } = client;
    topology?.close();
}

/**
 * The driver has no time limit for a single command. The limit of the server is not enough, because its answer can come
 * too late or never.
 */
const run = (client: MongoClient, command: Document, timeoutMs: number) =>
    attempt((signal) => client.db().command({ ...command, maxTimeMS: timeoutMs }, { signal })).pipe(
        Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
                Effect.andThen(
                    Effect.sync(() => cut(client)),
                    Effect.fail(failed(new CheckError(`${NAME} monitor timed out`)))
                ),
        })
    );

const isDocument = (value: unknown): value is Document =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const commandOf = Effect.fnUntraced(function* (query: string | null) {
    if (query === null || query === "") {
        return { ping: 1 };
    }
    const command = yield* Effect.try({ try: () => parseJsonSetting(query), catch: failed });
    return isDocument(command)
        ? command
        : yield* failed(new CheckError('The command must be a JSON object, such as {"ping": 1}'));
});

/** Compares the answer with what the owner expects. Returns the message of an up monitor. */
const judge = Effect.fnUntraced(function* (
    answer: Document,
    { json_path, expected_value }: typeof MongodbSettings.Type
): Effect.fn.Return<string, CheckFailed> {
    if (answer.ok !== 1) {
        return yield* failed(new CheckError("MongoDB command failed"));
    }
    const found = json_path ? yield* attempt(() => evaluateJsonata(json_path, answer)) : answer;
    if (!found) {
        return yield* failed(new CheckError("Queried value not found."));
    }
    if (expected_value) {
        return String(found) === expected_value
            ? "Command executed successfully and expected value was found"
            : yield* failed(
                  checkError`Query executed, but value is not equal to expected value, value was: [${JSON.stringify(found)}]`
              );
    }
    return json_path
        ? "Command executed successfully and the jsonata expression produces a result."
        : "Command executed successfully";
});

export const mongodbCheck: MonitorCheck<typeof MongodbSettings.Type> = {
    config: MongodbSettings,
    check: Effect.fnUntraced(function* (settings) {
        const command = yield* commandOf(settings.database_query);
        const timeoutMs = settings.timeout * 1000;
        const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
        const answer = yield* withConnection(
            {
                name: NAME,
                open: open(settings.database_connection_string ?? "", timeoutMs),
                close: (client) => attempt(() => client.close()),
                cut,
            },
            timeoutMs,
            (client) =>
                Effect.andThen(
                    connect(client),
                    withRemaining(NAME, deadline, (remaining) => run(client, command, remaining))
                )
        );
        return { status: UP, msg: yield* judge(answer, settings) };
    }),
};
