// @ts-nocheck

import { CheckError, checkError } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import type { Document, MongoClientOptions } from "mongodb";
import {
    MongoClient,
    MongoCompatibilityError,
    MongoNetworkError,
    MongoServerError,
    MongoServerSelectionError,
} from "mongodb";
import { evaluateJsonata } from "@/server/json-query";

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
function createClient(connectionString: string, options: MongoClientOptions): MongoClient {
    try {
        return new MongoClient(connectionString, options);
    } catch (error) {
        const reason =
            describeRefusal(connectionString, String(error?.message)) ??
            "It must have the form mongodb://host:port/database, with user:password@ before the host for a login, " +
                "or mongodb+srv:// without a port, with supported options only. " +
                "Special characters in the user name and password must be percent-encoded.";
        throw new CheckError(`The connection string is not valid. ${reason}`);
    }
}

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

async function connect(client: MongoClient) {
    try {
        await client.connect();
    } catch (error) {
        const cause: unknown = error instanceof MongoServerSelectionError ? (error.cause ?? error) : error;
        const code = codeOf(cause);
        // An error of the network with a code repeats these two.
        const { proxyHost, servername } = client.options;
        const isOwnAddress = code === undefined || (proxyHost === undefined && servername === undefined);
        if (cause instanceof MongoServerSelectionError || (isAboutServer(cause) && isOwnAddress)) {
            throw error;
        }
        const suffix = code === undefined ? "" : ` (${code})`;
        if (cause instanceof MongoNetworkError && proxyHost !== undefined) {
            throw new CheckError(`Cannot connect to the server through the proxy${suffix}`);
        }
        // The runtime writes this name.
        const [, name] = /^The "options\.(\w+)" property must be /.exec(String(error?.message)) ?? [];
        const options = name === undefined ? "options" : `option ${name}`;
        throw new CheckError(`Cannot connect with the ${options} of the connection string${suffix}`);
    }
}

/**
 * The driver has no time limit for a single command. The limit of the server is not enough, because its answer can come
 * too late or never.
 */
async function runCommand(client: MongoClient, command: Document, timeout: number) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeout);
    try {
        return await client.db().command({ ...command, maxTimeMS: timeout }, { signal: abort.signal });
    } catch (error) {
        if (abort.signal.aborted) {
            // Not a part of the public types. Without it, close() tells the server that the session has ended, and a
            // silent server keeps it waiting for a multiple of the timeout.
            const { topology }: { topology?: { close: () => void } } = client;
            topology?.close();
            throw new CheckError("MongoDB monitor timed out");
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

class MongodbMonitorType extends MonitorType {
    name = "mongodb";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        let command = { ping: 1 };
        if (monitor.databaseQuery) {
            command = parseJsonSetting(monitor.databaseQuery);
            if (typeof command !== "object" || command === null || Array.isArray(command)) {
                throw new CheckError('The command must be a JSON object, such as {"ping": 1}');
            }
        }

        let result = await this.runMongodbCommand(
            monitor.databaseConnectionString,
            command,
            (monitor.timeout ?? 20) * 1000
        );

        if (result["ok"] !== 1) {
            throw new CheckError("MongoDB command failed");
        } else {
            heartbeat.msg = "Command executed successfully";
        }

        if (monitor.jsonPath) {
            result = await evaluateJsonata(monitor.jsonPath, result);
            if (result) {
                heartbeat.msg = "Command executed successfully and the jsonata expression produces a result.";
            } else {
                throw new CheckError("Queried value not found.");
            }
        }

        if (monitor.expectedValue) {
            if (result.toString() === monitor.expectedValue) {
                heartbeat.msg = "Command executed successfully and expected value was found";
            } else {
                throw checkError`Query executed, but value is not equal to expected value, value was: [${JSON.stringify(result)}]`;
            }
        }

        heartbeat.status = UP;
    }

    /**
     * Connect to and run MongoDB command on a MongoDB database
     * @param {string} connectionString The database connection string
     * @param {object} command MongoDB command to run on the database
     * @param {number} timeout Connection and command timeout in milliseconds
     * @returns {Promise<(string[] | object[] | object)>} Response from server
     */
    async runMongodbCommand(connectionString, command, timeout) {
        const deadline = Date.now() + timeout;
        const client = createClient(connectionString, {
            connectTimeoutMS: timeout,
            serverSelectionTimeoutMS: timeout,
            socketTimeoutMS: timeout,
        });
        try {
            await connect(client);
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new CheckError("MongoDB monitor timed out");
            }
            return await runCommand(client, command, remaining);
        } finally {
            await client.close();
        }
    }
}

export { MongodbMonitorType };
