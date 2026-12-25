// @ts-nocheck

import { CheckError, checkError, describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { log } from "@/server/logger";
import { MYSQL_OPTIONS } from "@/server/monitor-types/mysql-options";
import { MonitorType } from "@/server/monitor-types/monitor-type";
import { UP } from "@/constants";
import dayjs from "dayjs";
import mysql from "mysql2";
import { ConditionVariable } from "@/server/monitor-conditions/variables";
import { defaultStringOperators } from "@/server/monitor-conditions/operators";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { evaluateExpressionGroup } from "@/server/monitor-conditions/evaluator";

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
 * Rejects a connection string whose query part sets what belongs in its address, or is itself a part of the address.
 * The MySQL client ignores these options, so the check would fail later with a misleading error, or check another
 * server or database. It also rejects TLS settings that are cut or malformed, which the client repeats in its error.
 * @param {string} connectionString The database connection string
 * @returns {void}
 * @throws {Error} If the query part has such an option. The message names options, never their values.
 */
function assertAddressOptions(connectionString: string) {
    if (!URL.canParse(connectionString)) {
        return;
    }
    const { searchParams, username } = new URL(connectionString);
    const query = connectionString.slice(connectionString.indexOf("?") + 1);
    const hasLoginInQuery = searchParams.size > 0 && username === "" && query.includes("@");
    if (hasLoginInQuery || Array.from(searchParams.keys()).some((name) => name.includes("@"))) {
        throw new CheckError(
            'The connection string has an "@" after a "?". ' +
                "Special characters in the user name and password must be percent-encoded, such as %3F for a question mark. " +
                'An "@" in the value of an option must be written as %40.'
        );
    }
    // The client uses the first one of several.
    const tls = searchParams.get("ssl") ?? "";
    if (/^\s*[{["]/.test(tls) && !isJson(tls)) {
        throw new CheckError(
            'The "ssl" option of the connection string is not valid JSON, which needs double quotes. ' +
                "Special characters in it must be percent-encoded, such as %26 for & and %23 for #."
        );
    }
    const misplaced = addressOptions.filter((name) => searchParams.has(name));
    if (misplaced.length > 0) {
        throw new CheckError(
            `The connection string sets ${misplaced.join(", ")} after the "?". ` +
                "Login details, host, port and database belong in the address itself: mysql://host:port/database, with user:password@ before the host"
        );
    }
}

/**
 * The address without the options that the client does not know. The client prints their names, and a name can be a
 * part of a value with an "&" that is not encoded.
 * @param {string} connectionString The database connection string
 * @returns {string} The connection string for the client
 */
function withoutUnknownOptions(connectionString: string) {
    if (!URL.canParse(connectionString)) {
        return connectionString;
    }
    const address = new URL(connectionString);
    const unknown = Array.from(address.searchParams.keys()).filter((name) => !MYSQL_OPTIONS.has(name));
    if (unknown.length === 0) {
        return connectionString;
    }
    unknown.forEach((name) => address.searchParams.delete(name));
    const misspelled = Array.from(MYSQL_OPTIONS).filter((option) =>
        unknown.some((name) => name.toLowerCase() === option.toLowerCase())
    );
    const hint = misspelled.length > 0 ? ` Capital letters matter in: ${misspelled.join(", ")}.` : "";
    log.warn(
        "mysql",
        `Options in the connection string that the MySQL client does not know: ${unknown.length}.${hint}`
    );
    return address.href;
}

class MysqlMonitorType extends MonitorType {
    name = "mysql";

    supportsConditions = true;
    conditionVariables = [new ConditionVariable("result", defaultStringOperators)];

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        let query = monitor.databaseQuery;
        if (!query || (typeof query === "string" && query.trim() === "")) {
            query = "SELECT 1";
        }

        // Use `radius_password` as `password` field for backwards compatibility
        // TODO: rename `radius_password` to `password` later for general use
        const password = monitor.radiusPassword;

        const stored: unknown = monitor.conditions;
        const conditions = ConditionExpressionGroup.fromMonitor({ conditions: stored });
        const hasConditions = conditions && conditions.children && conditions.children.length > 0;

        const startTime = dayjs().valueOf();
        try {
            assertAddressOptions(String(monitor.databaseConnectionString));
            if (hasConditions) {
                // When conditions are enabled, expect a single value result
                const result = await this.mysqlQuerySingleValue(
                    monitor.databaseConnectionString,
                    query,
                    password,
                    (monitor.timeout ?? 20) * 1000
                );
                heartbeat.ping = dayjs().valueOf() - startTime;

                const conditionsResult = evaluateExpressionGroup(conditions, { result: String(result) });

                if (!conditionsResult) {
                    throw checkError`Query result did not meet the specified conditions (${result})`;
                }

                heartbeat.status = UP;
                heartbeat.msg = "Query did meet specified conditions";
            } else {
                // Backwards compatible: just check connection and return row count
                const result = await this.mysqlQuery(
                    monitor.databaseConnectionString,
                    query,
                    password,
                    (monitor.timeout ?? 20) * 1000
                );
                heartbeat.ping = dayjs().valueOf() - startTime;
                heartbeat.status = UP;
                heartbeat.msg = result;
            }
        } catch (error) {
            heartbeat.ping = dayjs().valueOf() - startTime;
            // Re-throw condition errors as-is, wrap database errors
            if (error.message.includes("did not meet the specified conditions")) {
                throw error;
            }
            if (error.code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED") {
                throw new CheckError(`Database connection/query failed: ${fullLoginNeedsTls}`);
            }
            if (error instanceof TypeError && refusedOption.test(error.message)) {
                throw new CheckError(`Database connection/query failed: ${error.message}`);
            }
            if (error instanceof TypeError && error.message.startsWith("Unknown SSL profile")) {
                throw new CheckError(
                    'Database connection/query failed: The "ssl" option of the connection string names an unknown profile. ' +
                        "TLS settings must be JSON with double quotes."
                );
            }
            if (error instanceof TypeError && error.message.startsWith("Unknown charset")) {
                throw new CheckError(
                    'Database connection/query failed: The "charset" option of the connection string names an unknown character set.'
                );
            }
            const reason = describeConnectionError(error, secretsOfMonitor(monitor));
            throw new CheckError(`Database connection/query failed: ${reason}`);
        }
    }

    /**
     * Run a query on MySQL/MariaDB (backwards compatible - returns row count)
     * @param {string} connectionString The database connection string
     * @param {string} query The query to execute
     * @param {string} password Optional password override
     * @param {number} timeout Connection and query timeout in milliseconds
     * @returns {Promise<string>} Row count message
     */
    mysqlQuery(connectionString, query, password = undefined, timeout = 20_000) {
        return new Promise((resolve, reject) => {
            const connection = mysql.createConnection({
                uri: withoutUnknownOptions(String(connectionString ?? "")),
                password,
                connectTimeout: timeout,
            });

            connection.on("error", (err) => {
                connection.destroy();
                reject(err);
            });

            connection.query({ sql: query, timeout }, (err, res) => {
                // On a closed connection, end() emits another error, which would hide this one.
                if (err) {
                    reject(err);
                }

                if (err?.code === "PROTOCOL_SEQUENCE_TIMEOUT") {
                    connection.destroy();
                } else {
                    try {
                        connection.end();
                    } catch (_) {
                        connection.destroy();
                    }
                }

                if (err) {
                    return;
                }

                if (Array.isArray(res)) {
                    resolve("Rows: " + res.length);
                } else {
                    resolve("No Error, but the result is not an array. Type: " + typeof res);
                }
            });
        });
    }

    /**
     * Run a query on MySQL/MariaDB expecting a single value result
     * @param {string} connectionString The database connection string
     * @param {string} query The query to execute
     * @param {string} password Optional password override
     * @param {number} timeout Connection and query timeout in milliseconds
     * @returns {Promise<any>} Single value from the first column of the first row
     */
    mysqlQuerySingleValue(connectionString, query, password = undefined, timeout = 20_000) {
        return new Promise((resolve, reject) => {
            const connection = mysql.createConnection({
                uri: withoutUnknownOptions(String(connectionString ?? "")),
                password,
                connectTimeout: timeout,
            });

            connection.on("error", (err) => {
                connection.destroy();
                reject(err);
            });

            connection.query({ sql: query, timeout }, (err, res) => {
                // On a closed connection, end() emits another error, which would hide this one.
                if (err) {
                    reject(err);
                }

                if (err?.code === "PROTOCOL_SEQUENCE_TIMEOUT") {
                    connection.destroy();
                } else {
                    try {
                        connection.end();
                    } catch (_) {
                        connection.destroy();
                    }
                }

                if (err) {
                    return;
                }

                // Check if we have results
                if (!Array.isArray(res) || res.length === 0) {
                    reject(new CheckError("Query returned no results"));
                    return;
                }

                // Check if we have multiple rows
                if (res.length > 1) {
                    reject(new CheckError("Multiple values were found, expected only one value"));
                    return;
                }

                const firstRow = res[0];
                const columnNames = Object.keys(firstRow);

                // Check if we have multiple columns
                if (columnNames.length > 1) {
                    reject(new CheckError("Multiple columns were found, expected only one value"));
                    return;
                }

                // Return the single value from the first (and only) column
                resolve(firstRow[columnNames[0]]);
            });
        });
    }
}

export { MysqlMonitorType };
