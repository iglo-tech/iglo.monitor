// @ts-nocheck

import { CheckError, checkError } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import type { Document, MongoClientOptions } from "mongodb";
import { MongoClient } from "mongodb";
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
// Version 4 of the driver also accepted values such as 1, 0, yes and no here.
const SWITCHES = [
    "directConnection",
    "loadBalanced",
    "retryReads",
    "retryWrites",
    "tls",
    "ssl",
    "tlsInsecure",
    "tlsAllowInvalidCertificates",
    "tlsAllowInvalidHostnames",
    "journal",
    "j",
    "fsync",
    "bsonRegExp",
    "checkKeys",
    "enableUtf8Validation",
    "forceServerObjectId",
    "ignoreUndefined",
    "monitorCommands",
    "noDelay",
    "promoteBuffers",
    "promoteLongs",
    "promoteValues",
    "raw",
    "serializeFunctions",
];

// The driver reads these only when it connects, and then its errors repeat the value.
const REPEATED_OPTIONS = [
    "proxyHost",
    "tlsCAFile",
    "tlsCRLFile",
    "tlsCertificateKeyFile",
    "localAddress",
    "localPort",
    "secureProtocol",
    "minDHSize",
    "checkServerIdentity",
    "keepAliveInitialDelay",
    "connectionType",
];
// Some errors repeat only the start of a longer value.
const REPEATED_LENGTH = 20;

function readOptions(connectionString: unknown) {
    const query = new URLSearchParams(String(connectionString).split("?").slice(1).join("?"));
    return Array.from(query, ([name, value]) => ({ name: name.toLowerCase(), value }));
}

/** Names from these lists, so that no part of the connection string is repeated. */
function describeRefusal(connectionString: unknown, reason: string) {
    const values = new Map(readOptions(connectionString).map(({ name, value }) => [name, value]));
    if (reason.includes("unsupported options")) {
        const removed = REMOVED_OPTIONS.filter((name) => values.has(name.toLowerCase()));
        return removed.length > 0
            ? `The MongoDB driver no longer supports these options: ${removed.join(", ")}`
            : undefined;
    }
    if (reason.endsWith('must be either "true" or "false"')) {
        const switches = SWITCHES.filter((name) => !/^(true|false)$/.test(values.get(name.toLowerCase()) ?? "true"));
        return switches.length > 0 ? `These options must be true or false: ${switches.join(", ")}` : undefined;
    }
    // The driver refuses unknown options first, so this is the name of one that it knows.
    const [, repeated] = /^URI option "(\w+)" cannot appear more than once/.exec(reason) ?? [];
    return repeated === undefined ? undefined : `This option appears more than once: ${repeated}`;
}

/** The driver repeats parts of a connection string that it cannot read, so its error is replaced. */
function createClient(connectionString: string, options: MongoClientOptions): MongoClient {
    try {
        return new MongoClient(connectionString, options);
    } catch (error) {
        const reason =
            describeRefusal(connectionString, String(error?.message)) ??
            "It must have the form mongodb://user:password@host:port/database, " +
                "or mongodb+srv:// without a port, with supported options only. " +
                "Special characters in the user name and password must be percent-encoded.";
        throw new CheckError(`The connection string is not valid. ${reason}`);
    }
}

/** The option that keeps the driver from connecting, if its error repeats the value. */
function findRepeatedOption(connectionString: unknown, reason: string) {
    const text = reason.toLowerCase();
    const options = readOptions(connectionString).filter(({ value }) => value !== "");
    return REPEATED_OPTIONS.find((known) =>
        options.some(
            ({ name, value }) =>
                name === known.toLowerCase() &&
                (text.includes(value.slice(0, REPEATED_LENGTH).toLowerCase()) || text.includes(`"options.${name}"`))
        )
    );
}

/** The code of the system, such as ENOENT. The driver wraps an error of the network up to two times. */
function systemCode(error: unknown): string | undefined {
    let current = error;
    for (let depth = 0; depth < 3 && current instanceof Error; depth++) {
        if ("code" in current && typeof current.code === "string" && /^E[A-Z_]+$/.test(current.code)) {
            return current.code;
        }
        current = current.cause;
    }
    return undefined;
}

async function connect(client: MongoClient, connectionString: unknown) {
    try {
        await client.connect();
    } catch (error) {
        const option = findRepeatedOption(connectionString, String(error?.message));
        if (option === undefined) {
            throw error;
        }
        const code = systemCode(error);
        throw new CheckError(
            `Cannot connect with the option ${option} of the connection string${code === undefined ? "" : ` (${code})`}`
        );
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
            await connect(client, connectionString);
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
