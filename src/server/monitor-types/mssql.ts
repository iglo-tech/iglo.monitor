// @ts-nocheck

import { CheckError, describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { log } from "@/server/logger";
import { UP } from "@/constants";
import dayjs from "dayjs";
import mssql from "mssql";
import { MSSQL_SCHEMA, parse } from "@tediousjs/connection-string";
import { ConditionVariable } from "@/server/monitor-conditions/variables";
import { defaultStringOperators } from "@/server/monitor-conditions/operators";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { evaluateExpressionGroup } from "@/server/monitor-conditions/evaluator";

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

/** A query result that does not meet the conditions of the monitor. */
class ConditionError extends CheckError {}

/** A value in the connection string that is not valid. */
class OptionError extends CheckError {}

/**
 * Finds the value that the SQL Server client uses for an option that can have several names.
 * @param {ReturnType<typeof parse>} options The options of the connection string
 * @param {string} option The main name of the option
 * @returns {{ name: string, value: string }} The name in the connection string, and the value as it is written there
 */
function findOption(options: ReturnType<typeof parse>, option: string) {
    const key = option.toLowerCase();
    const alias = options.has(key) ? undefined : MSSQL_SCHEMA[key]?.aliases?.find((name) => options.has(name));
    return {
        name: alias?.replaceAll(/\b[a-z]/g, (letter) => letter.toUpperCase()) ?? option,
        value: options.get(alias ?? key) ?? "",
    };
}

/**
 * Refuses a connection string with a value that the SQL Server client would misread: it takes any unknown text as
 * "yes", which can turn off the certificate check, and a port that it cannot read as 1433. For this, it compares each
 * value with the configuration that the client makes of it. The client also repeats a wrong number in its error. The
 * errors here name the option, never its value, which may hold a part of a password.
 * @param {string} connectionString The database connection string
 * @returns {boolean} Whether the connection string asks for strict encryption
 * @throws {OptionError} If an option has a value that is not valid
 */
function checkOptions(connectionString: string) {
    const options = parse(connectionString);
    for (const option of numberOptions) {
        const { name, value } = findOption(options, option);
        // An empty value counts as not set.
        if (value.trim() !== "" && Number.isNaN(Number.parseInt(value, 10))) {
            throw new OptionError(
                `The option "${name}" of the connection string must be a number. Correct it or remove it.`
            );
        }
    }

    const { config } = new mssql.ConnectionPool(connectionString);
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
            throw new OptionError(`The option "${option}" of the connection string must be ${allowed}.`);
        }
    }

    const server = findOption(options, "Data Source");
    const port = /,([^,\\]*)(?:\\[^\\]*)?$/.exec(server.value)?.[1];
    // With an instance name the client asks the server for the port.
    const isPort = Number(port) === config.port && config.port >= 1 && config.port <= 65_535;
    if (port !== undefined && !instanceName && !isPort) {
        throw new OptionError(
            `The port after the comma in the option "${server.name}" must be a number from 1 to 65535.`
        );
    }
    return encrypt === "strict";
}

/**
 * The message to show for a failed check. It adds the option of the connection string that decides about encryption.
 * @param {unknown} error The error of the check
 * @param {string} reason The text of the error without what is private
 * @param {boolean} strict Whether the connection string asks for strict encryption
 * @returns {string} The message
 */
function describeError(error: unknown, reason: string, strict: boolean) {
    const message = error instanceof Error ? error.message : String(error);
    const sentence = reason.endsWith(".") ? reason : `${reason}.`;
    // Only an error of the connection is about TLS. The message of a query can hold the same words.
    if (!tlsErrorCodes.has(error?.code)) {
        return reason;
    }
    if (message.includes("Server did not negotiate encryption")) {
        return (
            "The server does not offer TLS, but the connection must be encrypted, which is the default. " +
            "Only if the server really has no TLS, set Encrypt=false in the connection string."
        );
    }
    if (strict && /certificate|TLS|SSL/i.test(message)) {
        return (
            `${sentence} The connection string sets Encrypt=strict, which needs a server that supports it, such as ` +
            "SQL Server 2022, with a trusted certificate. Encrypt=true works with every server that has TLS."
        );
    }
    if (/certificate/i.test(message)) {
        return (
            `${sentence} The server's certificate is not trusted. Only if you accept a connection without ` +
            "this check, set TrustServerCertificate=true in the connection string."
        );
    }
    return reason;
}

class MssqlMonitorType extends MonitorType {
    name = "sqlserver";

    supportsConditions = true;
    conditionVariables = [new ConditionVariable("result", defaultStringOperators)];

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        let query = monitor.databaseQuery;
        // No query provided by user, use SELECT 1
        if (!query || (typeof query === "string" && query.trim() === "")) {
            query = "SELECT 1";
        }

        const conditions = monitor.conditions ? ConditionExpressionGroup.fromMonitor(monitor) : null;
        const hasConditions = conditions && conditions.children && conditions.children.length > 0;

        const startTime = dayjs().valueOf();
        let strict = false;
        try {
            strict = checkOptions(String(monitor.databaseConnectionString));
            if (hasConditions) {
                // When conditions are enabled, expect a single value result
                const result = await this.mssqlQuerySingleValue(
                    monitor.databaseConnectionString,
                    query,
                    (monitor.timeout ?? 20) * 1000
                );
                heartbeat.ping = dayjs().valueOf() - startTime;

                const conditionsResult = evaluateExpressionGroup(conditions, { result: String(result) });

                if (!conditionsResult) {
                    throw new ConditionError(["Query result did not meet the specified conditions (", ")"], [result]);
                }

                heartbeat.status = UP;
                heartbeat.msg = "Query did meet specified conditions";
            } else {
                // Backwards compatible: just check connection and return row count
                const result = await this.mssqlQuery(
                    monitor.databaseConnectionString,
                    query,
                    (monitor.timeout ?? 20) * 1000
                );
                heartbeat.ping = dayjs().valueOf() - startTime;
                heartbeat.status = UP;
                heartbeat.msg = result;
            }
        } catch (error) {
            heartbeat.ping = dayjs().valueOf() - startTime;
            // Re-throw condition errors as-is, wrap database errors
            if (error instanceof ConditionError) {
                throw error;
            }
            const reason = describeError(error, describeConnectionError(error, secretsOfMonitor(monitor)), strict);
            throw new CheckError(`Database connection/query failed: ${reason}`);
        }
    }

    /**
     * Run a query on MSSQL server (backwards compatible - returns row count)
     * @param {string} connectionString The database connection string
     * @param {string} query The query to validate the database with
     * @param {number} timeout Connection and request timeout in milliseconds
     * @returns {Promise<string>} Row count message
     */
    async mssqlQuery(connectionString, query, timeout) {
        let pool;
        const deadline = Date.now() + timeout;
        try {
            pool = new mssql.ConnectionPool(connectionString);
            pool.config.connectionTimeout = timeout;
            pool.config.requestTimeout = timeout;
            await pool.connect();
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new CheckError("MSSQL monitor timed out");
            }
            pool.config.requestTimeout = remaining;
            const result = await pool.request().query(query);

            if (result.recordset) {
                return "Rows: " + result.recordset.length;
            } else {
                return "No Error, but the result is not an array. Type: " + typeof result.recordset;
            }
        } catch (err) {
            log.debug("sqlserver", "Error caught in the query execution.", err.code);
            throw err;
        } finally {
            if (pool) {
                await pool.close();
            }
        }
    }

    /**
     * Run a query on MSSQL server expecting a single value result
     * @param {string} connectionString The database connection string
     * @param {string} query The query to validate the database with
     * @param {number} timeout Connection and request timeout in milliseconds
     * @returns {Promise<any>} Single value from the first column of the first row
     */
    async mssqlQuerySingleValue(connectionString, query, timeout) {
        let pool;
        const deadline = Date.now() + timeout;
        try {
            pool = new mssql.ConnectionPool(connectionString);
            pool.config.connectionTimeout = timeout;
            pool.config.requestTimeout = timeout;
            await pool.connect();
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new CheckError("MSSQL monitor timed out");
            }
            pool.config.requestTimeout = remaining;
            const result = await pool.request().query(query);

            // Check if we have results
            if (!result.recordset || result.recordset.length === 0) {
                throw new CheckError("Query returned no results");
            }

            // Check if we have multiple rows
            if (result.recordset.length > 1) {
                throw new CheckError("Multiple values were found, expected only one value");
            }

            const firstRow = result.recordset[0];
            const columnNames = Object.keys(firstRow);

            // Check if we have multiple columns
            if (columnNames.length > 1) {
                throw new CheckError("Multiple columns were found, expected only one value");
            }

            // Return the single value from the first (and only) column
            return firstRow[columnNames[0]];
        } catch (err) {
            log.debug("sqlserver", "Error caught in the query execution.", err.code);
            throw err;
        } finally {
            if (pool) {
                await pool.close();
            }
        }
    }
}

export { MssqlMonitorType };
