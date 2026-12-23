// @ts-nocheck

import { MonitorType } from "@/server/monitor-types/monitor-type";
import { log } from "@/server/logger";
import { UP } from "@/constants";
import dayjs from "dayjs";
import mssql from "mssql";
import { parse } from "@tediousjs/connection-string";
import { ConditionVariable } from "@/server/monitor-conditions/variables";
import { defaultStringOperators } from "@/server/monitor-conditions/operators";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { evaluateExpressionGroup } from "@/server/monitor-conditions/evaluator";

const numberOptions = [
    "Connection Timeout",
    "Connect Timeout",
    "Timeout",
    "Request Timeout",
    "ConnectRetryInterval",
    "Max Pool Size",
    "Min Pool Size",
    "Packet Size",
];
const yesNoValues = new Set(["true", "yes", "1", "false", "no", "0"]);
const encryptValues = new Set([...yesNoValues, "strict", "mandatory", "optional"]);
const yesNoOptions = ["TrustServerCertificate", "MultiSubnetFailover", "UseUTC", "Stream", "ParseJSON"];
const serverOptions = ["Data Source", "Server", "Address", "Addr", "Network Address"];

/** A query result that does not meet the conditions of the monitor. */
class ConditionError extends Error {}

/** A value in the connection string that is not valid. */
class OptionError extends Error {}

/**
 * Refuses a connection string with a value that the SQL Server client would misread: it takes any unknown text as
 * "yes", which can turn off the certificate check, and a port that it cannot read as 1433. The client also repeats a
 * wrong number in its error. The errors here name the option, never its value, which may hold a part of a password.
 * @param {string} connectionString The database connection string
 * @returns {boolean} Whether the connection string asks for strict encryption
 * @throws {OptionError} If an option has a value that is not valid
 */
function checkOptions(connectionString: string) {
    const options = parse(connectionString);
    // An empty value counts as not set.
    const read = (name: string) => options.get(name)?.trim().toLowerCase() ?? "";
    for (const name of numberOptions) {
        if (read(name) !== "" && Number.isNaN(Number.parseInt(read(name), 10))) {
            throw new OptionError(
                `The option "${name}" of the connection string must be a number. Correct it or remove it.`
            );
        }
    }
    for (const name of yesNoOptions) {
        if (read(name) !== "" && !yesNoValues.has(read(name))) {
            throw new OptionError(`The option "${name}" of the connection string must be true or false.`);
        }
    }
    if (read("Encrypt") !== "" && !encryptValues.has(read("Encrypt"))) {
        throw new OptionError('The option "Encrypt" of the connection string must be true, false or strict.');
    }
    for (const name of serverOptions) {
        // With an instance name the client asks the server for the port.
        const port = read(name).includes("\\") ? undefined : /,([^,]*)$/.exec(read(name))?.[1]?.trim();
        if (port && !(/^\d+$/.test(port) && Number(port) >= 1 && Number(port) <= 65_535)) {
            throw new OptionError(`The port after the comma in the option "${name}" must be a number from 1 to 65535.`);
        }
    }
    return read("Encrypt") === "strict";
}

/**
 * The message to show for a failed check. It adds the option of the connection string that decides about encryption.
 * @param {unknown} error The error of the check
 * @param {boolean} strict Whether the connection string asks for strict encryption
 * @returns {string} The message
 */
function describeError(error: unknown, strict: boolean) {
    const message = error instanceof Error ? error.message : String(error);
    const sentence = message.endsWith(".") ? message : `${message}.`;
    if (error instanceof OptionError) {
        return message;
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
    return message;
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
                    throw new ConditionError(`Query result did not meet the specified conditions (${result})`);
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
            throw new Error(`Database connection/query failed: ${describeError(error, strict)}`);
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
                throw new Error("MSSQL monitor timed out");
            }
            pool.config.requestTimeout = remaining;
            const result = await pool.request().query(query);

            if (result.recordset) {
                return "Rows: " + result.recordset.length;
            } else {
                return "No Error, but the result is not an array. Type: " + typeof result.recordset;
            }
        } catch (err) {
            log.debug("sqlserver", "Error caught in the query execution.", err.message);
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
                throw new Error("MSSQL monitor timed out");
            }
            pool.config.requestTimeout = remaining;
            const result = await pool.request().query(query);

            // Check if we have results
            if (!result.recordset || result.recordset.length === 0) {
                throw new Error("Query returned no results");
            }

            // Check if we have multiple rows
            if (result.recordset.length > 1) {
                throw new Error("Multiple values were found, expected only one value");
            }

            const firstRow = result.recordset[0];
            const columnNames = Object.keys(firstRow);

            // Check if we have multiple columns
            if (columnNames.length > 1) {
                throw new Error("Multiple columns were found, expected only one value");
            }

            // Return the single value from the first (and only) column
            return firstRow[columnNames[0]];
        } catch (err) {
            log.debug("sqlserver", "Error caught in the query execution.", err.message);
            throw err;
        } finally {
            if (pool) {
                await pool.close();
            }
        }
    }
}

export { MssqlMonitorType };
