import { describe, test, expect, beforeAll, afterAll, afterEach, spyOn, setDefaultTimeout } from "bun:test";
import net from "node:net";
import oracledb from "oracledb";
import { eventually } from "@/../test/integration-test/contracts/monitor-checks";
import { listen, sockets, stopStandIns } from "@/../test/integration-test/contracts/stand-ins/mongodb";
import { OracleDbContainer } from "@testcontainers/oraclefree";
import type { StartedOracleDbContainer } from "@testcontainers/oraclefree";
import { asClass } from "@/../test/prepared-checks";
import { oracledbCheck } from "@/server/monitor-types/oracledb";
import { UP, PENDING } from "@/constants";

const ORACLE_IMAGE = "gvenzl/oracle-free:23-slim-faststart";
const APP_USER = "iglo_monitor";
const APP_USER_PASSWORD = "Oracle123";

setDefaultTimeout(180_000);

/**
 * Create a monitor payload for Oracle monitor tests.
 * @param {object} overrides Partial monitor overrides
 * @returns {object} Monitor payload
 */
function createMonitor(overrides = {}) {
    return {
        basic_auth_user: APP_USER,
        basic_auth_pass: APP_USER_PASSWORD,
        conditions: "[]",
        ...overrides,
    };
}

/**
 * Create a baseline heartbeat object for Oracle monitor tests.
 * @returns {{msg: string, status: string}} Heartbeat payload
 */
function createHeartbeat() {
    return {
        msg: "",
        status: PENDING,
    };
}

/**
 * Helper function to create and start an Oracle container.
 * @returns {Promise<{container: import("@testcontainers/oraclefree").StartedOracleDbContainer, connectString: string}>}
 */
async function createAndStartOracleContainer() {
    const container = await new OracleDbContainer(ORACLE_IMAGE)
        .withUsername(APP_USER)
        .withPassword(APP_USER_PASSWORD)
        .start();

    return {
        container,
        connectString: container.getUrl(),
    };
}

describe.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))(
    "Oracle Database Monitor",
    () => {
        let container: StartedOracleDbContainer;

        let connectString: string;

        beforeAll(async () => {
            const oracle = await createAndStartOracleContainer();
            container = oracle.container;
            connectString = oracle.connectString;
        });

        afterEach(stopStandIns);

        afterAll(async () => {
            if (container) {
                await container.stop();
            }
        });

        test("check() sets status to UP when Oracle server is reachable", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
            });
            const heartbeat = createHeartbeat();

            await oracleMonitor.check(monitor, heartbeat, {});
            expect(heartbeat.status).toBe(UP);
        });

        test("check() rejects when Oracle server is not reachable", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: "localhost:1/FREEPDB1",
            });
            const heartbeat = createHeartbeat();

            await expect(oracleMonitor.check(monitor, heartbeat, {})).rejects.toThrow(
                "Database connection/query failed"
            );
            expect(heartbeat.status).not.toBe(UP);
        });

        test("check() sets status to UP when custom query returns single value", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
                databaseQuery: "SELECT 42 FROM DUAL",
            });
            const heartbeat = createHeartbeat();

            await oracleMonitor.check(monitor, heartbeat, {});
            expect(heartbeat.status).toBe(UP);
        });

        test("check() sets status to UP when custom query result meets condition", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
                databaseQuery: "SELECT 42 AS value FROM DUAL",
                conditions: JSON.stringify([
                    {
                        type: "expression",
                        andOr: "and",
                        variable: "result",
                        operator: "equals",
                        value: "42",
                    },
                ]),
            });
            const heartbeat = createHeartbeat();

            await oracleMonitor.check(monitor, heartbeat, {});
            expect(heartbeat.status).toBe(UP);
        });

        test("check() rejects when custom query result does not meet condition", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
                databaseQuery: "SELECT 99 AS value FROM DUAL",
                conditions: JSON.stringify([
                    {
                        type: "expression",
                        andOr: "and",
                        variable: "result",
                        operator: "equals",
                        value: "42",
                    },
                ]),
            });
            const heartbeat = createHeartbeat();

            await expect(oracleMonitor.check(monitor, heartbeat, {})).rejects.toEqual(
                new Error("Query result did not meet the specified conditions (99)")
            );
            expect(heartbeat.status).toBe(PENDING);
        });

        test("check() rejects when query returns no results with conditions", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
                databaseQuery: "SELECT 1 AS value FROM DUAL WHERE 1 = 0",
                conditions: JSON.stringify([
                    {
                        type: "expression",
                        andOr: "and",
                        variable: "result",
                        operator: "equals",
                        value: "1",
                    },
                ]),
            });
            const heartbeat = createHeartbeat();

            await expect(oracleMonitor.check(monitor, heartbeat, {})).rejects.toEqual(
                new Error("Database connection/query failed: Query returned no results")
            );
            expect(heartbeat.status).toBe(PENDING);
        });

        test("check() rejects when query returns multiple rows with conditions", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
                databaseQuery: "SELECT 1 AS value FROM DUAL UNION ALL SELECT 2 AS value FROM DUAL",
                conditions: JSON.stringify([
                    {
                        type: "expression",
                        andOr: "and",
                        variable: "result",
                        operator: "equals",
                        value: "1",
                    },
                ]),
            });
            const heartbeat = createHeartbeat();

            await expect(oracleMonitor.check(monitor, heartbeat, {})).rejects.toEqual(
                new Error("Database connection/query failed: Multiple values were found, expected only one value")
            );
            expect(heartbeat.status).toBe(PENDING);
        });

        test("check() rejects when query returns multiple columns with conditions", async () => {
            const oracleMonitor = asClass(oracledbCheck);
            const monitor = createMonitor({
                databaseConnectionString: connectString,
                databaseQuery: "SELECT 1 AS col1, 2 AS col2 FROM DUAL",
                conditions: JSON.stringify([
                    {
                        type: "expression",
                        andOr: "and",
                        variable: "result",
                        operator: "equals",
                        value: "1",
                    },
                ]),
            });
            const heartbeat = createHeartbeat();

            await expect(oracleMonitor.check(monitor, heartbeat, {})).rejects.toEqual(
                new Error("Database connection/query failed: Multiple columns were found, expected only one value")
            );
            expect(heartbeat.status).toBe(PENDING);
        });

        // The driver only gives its connection after the login, so a stop during the login cuts it afterwards.
        test.each([
            ["during the login", "SELECT 1 FROM DUAL", true],
            ["during a query", "BEGIN DBMS_SESSION.SLEEP(30); END;", false],
        ])("a stop %s leaves no connection open", async (_name, databaseQuery, isInLogin) => {
            const [address = "", service] = connectString.split("/");
            const [host = "", port] = address.split(":");
            let accepted = 0;
            let isSilent = false;
            let isAsked = false;
            let sent = "";
            const answers = Promise.withResolvers<void>();
            const proxy = await listen((socket) => {
                accepted++;
                const target = net.connect(Number(port), host);
                socket.pipe(target);
                socket.on("data", (chunk) => {
                    sent = (sent + chunk.toString("latin1")).slice(-10_000);
                    isAsked ||= sent.includes(databaseQuery);
                });
                void answers.promise.then(() => target.on("data", (chunk) => isSilent || socket.write(chunk)));
                socket.on("close", () => target.destroy());
                target.on("error", () => socket.destroy());
            });
            const monitor = createMonitor({
                databaseConnectionString: `127.0.0.1:${proxy}/${service}`,
                databaseQuery,
                timeout: 20,
            });
            // The driver also closes a connection that the garbage collector finds. The spy keeps it from being found.
            const { getConnection } = oracledb;
            using logins = spyOn(oracledb, "getConnection").mockImplementation(async (options) => {
                const connection = await getConnection(options);
                // After a login that came too late, the server does not even answer a goodbye.
                isSilent = isInLogin;
                return connection;
            });
            const stop = new AbortController();
            const stopped = Promise.allSettled([
                asClass(oracledbCheck).check(monitor, createHeartbeat(), {}, stop.signal),
            ]);
            expect(await eventually(() => accepted > 0)).toBe(true);
            if (!isInLogin) {
                answers.resolve();
                expect(await eventually(() => isAsked, 15_000)).toBe(true);
            }
            expect(sockets.size).toBe(1);
            stop.abort();

            expect(await stopped).toMatchObject([{ status: "rejected" }]);
            // The login goes on, and gives a connection that nobody waits for.
            answers.resolve();
            expect(await eventually(() => sockets.size === 0, 10_000)).toBe(true);
            expect(logins).toHaveBeenCalledTimes(1);
        });
    }
);
