import { afterEach, describe, expect, spyOn, test } from "bun:test";
import timers from "node:timers";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { UP } from "@/constants";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { asClass } from "@/../test/prepared-checks";
import { eventually } from "@/../test/integration-test/contracts/monitor-checks";
import { mysqlCheck } from "@/server/monitor-types/mysql";
import {
    ok,
    rows,
    error,
    startServer,
    stopStandIns,
    scramble,
} from "@/../test/integration-test/contracts/stand-ins/mysql";
import type { Login } from "@/../test/integration-test/contracts/stand-ins/mysql";

afterEach(stopStandIns);

async function check(
    connectionString: string,
    values: { radiusPassword?: string; databaseQuery?: string; conditions?: string } = {}
) {
    const heartbeat = { status: 0, msg: "" };
    const monitor = { databaseConnectionString: connectionString, conditions: "[]", timeout: 5, ...values };
    await asClass(mysqlCheck).check(monitor, heartbeat, {});
    return heartbeat;
}

/** The error that a check ends with, as it is shown. */
async function failure(...[databaseConnectionString, values]: Parameters<typeof check>) {
    try {
        await check(databaseConnectionString, values);
    } catch (error_) {
        return `Error: ${describeConnectionError(error_, secretsOfMonitor({ databaseConnectionString, ...values }))}`;
    }
    throw new Error("The check did not fail");
}

const accept: Login = () => [ok];

const condition = { type: "expression", andOr: "and", variable: "result", operator: "equals" };

const values = (value: string) => ({
    databaseQuery: "SELECT '?' AS value",
    conditions: JSON.stringify([{ ...condition, value }]),
});

describe("MysqlMonitorType with a fake server", () => {
    test("a stop during the query ends the timer of the driver", async () => {
        const { address, received } = startServer(accept, { result: [] });
        using started = spyOn(timers, "setTimeout");
        using ended = spyOn(globalThis, "clearTimeout");
        const stop = new AbortController();
        const monitor = { databaseConnectionString: `mysql://user@${address}/shop`, conditions: "[]", timeout: 1 };
        const stopped = Promise.allSettled([asClass(mysqlCheck).check(monitor, {}, {}, stop.signal)]);
        expect(await eventually(() => received.length > 1)).toBe(true);
        stop.abort();
        expect(await stopped).toMatchObject([{ status: "rejected" }]);
        // The first timer is for the connection, and the second one for the query.
        const [, timer] = started.mock.results.map(({ value }) => value);
        expect(timer).toBeDefined();
        expect(ended.mock.calls.some(([ending]) => ending === timer)).toBe(true);
    });

    test("logs in with the user and database of the connection string, and counts the rows", async () => {
        const { address, received } = startServer(accept, { result: rows("a", "b") });
        expect(await check(`mysql://us%40er:secret@${address}/shop?charset=utf8mb4`)).toMatchObject({
            status: UP,
            msg: "Rows: 2",
        });
        expect(received[0]?.toString("latin1")).toContain("us@er\0");
        expect(received[0]?.toString("latin1")).toContain("shop\0mysql_native_password\0");
        expect(received[1]?.toString()).toEndWith("SELECT 1");
    });

    test("compares a single value with the conditions", async () => {
        const { address, received } = startServer(accept);
        expect(await check(`mysql://user@${address}/`, values("42"))).toMatchObject({ status: UP });
        expect(received[1]?.toString()).toEndWith("SELECT '?' AS value");
        expect(await failure(`mysql://user@${address}/`, values("7"))).toContain(
            "Query result did not meet the specified conditions (42)"
        );
    });

    test("reports the error of a refused login", async () => {
        const { address } = startServer(() => [error(1045, "Access denied for user 'user'")]);
        expect(await failure(`mysql://user:wrong@${address}/`)).toContain(
            "Database connection/query failed: Access denied for user 'user'"
        );
    });

    test.each([
        ["without conditions", {}],
        ["with conditions", values("42")],
    ])("shows why the server cannot be reached, %s", async (_case, settings) => {
        expect(await failure("mysql://user@127.0.0.1:1/", settings)).toContain(
            "Database connection/query failed: connect ECONNREFUSED 127.0.0.1:1"
        );
    });

    test("uses TLS when the connection string asks for it, and verifies the certificate by default", async () => {
        const { address, received } = startServer(accept);
        const login = `mysql://user:secret@${address}/?ssl=`;
        expect(await failure(`${login}{}`)).toMatch(/certificate/);
        // Only the packet that asks for TLS, not the login.
        expect(received.map(({ length }) => length)).toEqual([32]);
        expect(await check(`${login}{"rejectUnauthorized":false}`)).toMatchObject({ status: UP, msg: "Rows: 1" });
    });

    test("asks for the key of the server without TLS only when the connection string allows it", async () => {
        const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
        const pem = Buffer.from(publicKey.export({ type: "spki", format: "pem" }));
        const askForKey = Buffer.from([2]);
        let password = "";
        // The server does not have the password cached: it asks for full authentication, then sends its key.
        const { address, received } = startServer(
            (packet, step) => {
                if (step === 0) {
                    return [Buffer.from([1, 4])];
                }
                if (step === 1) {
                    return packet.equals(askForKey)
                        ? [Buffer.concat([Buffer.from([1]), pem])]
                        : [error(1045, "The client did not ask for the key")];
                }
                const padding = constants.RSA_PKCS1_OAEP_PADDING;
                const masked = privateDecrypt({ key: privateKey, padding }, packet);
                password = Buffer.from(masked.map((byte, index) => byte ^ (scramble[index % 20] ?? 0))).toString();
                return [ok];
            },
            { plugin: "caching_sha2_password" }
        );
        const values = { radiusPassword: "s3cret" };
        const message = await failure(`mysql://user@${address}/`, values);
        expect(message).toContain("The safe way is TLS with a verified certificate");
        expect(message).toContain("docs/operations.md#mysql-logins");
        expect(message).toContain("after a restart of the MySQL server");
        expect(message).not.toContain("s3cret");
        // Only the login packet: neither the request for the key nor a password follows.
        expect(received).toHaveLength(1);
        expect(await check(`mysql://user@${address}/?allowPublicKeyRetrieval=true`, values)).toMatchObject({
            status: UP,
        });
        expect(password).toBe("s3cret\0");
    });

    test.each([
        ["enableCleartextPlugin=1", "The `enableCleartextPlugin` option must be a boolean"],
        ["allowPublicKeyRetrieval=1", "The `allowPublicKeyRetrieval` option must be a boolean"],
        ["maxAllowedPacket=0", "maxAllowedPacket must be a positive integer"],
        [
            "allowPublicKeyRetrieval=true&enableCleartextPlugin=1",
            "The `enableCleartextPlugin` option must be a boolean",
        ],
    ])("names an option with a value that the client refuses: %s", async (option, reason) => {
        expect(await failure(`mysql://user:s3cret@127.0.0.1:1/?${option}`)).toContain(reason);
    });

    test("does not need the key of the server with TLS", async () => {
        const { address, received } = startServer((_packet, step) => [step === 0 ? Buffer.from([1, 4]) : ok], {
            plugin: "caching_sha2_password",
        });
        const login = `mysql://user:s3cret@${address}/?ssl={"rejectUnauthorized":false}`;
        expect(await check(login)).toMatchObject({ status: UP });
        // After the packet that asks for TLS and the login: the password, inside the encrypted connection.
        expect(received[2]?.toString()).toBe("s3cret\0");
    });

    test("sends a clear-text password only when the connection string allows it", async () => {
        const { address, received } = startServer((_packet, step) =>
            step === 0 ? [Buffer.from("\u00femysql_clear_password\0", "latin1")] : [ok]
        );
        const message = await failure(`mysql://user:s3cret@${address}/`);
        expect(message).toContain("mysql_clear_password");
        expect(message).toContain("set the `enableCleartextPlugin` option to `true`");
        expect(message).not.toContain("s3cret");
        expect(received.some((packet) => packet.includes("s3cret"))).toBe(false);
        expect(await check(`mysql://user:s3cret@${address}/?enableCleartextPlugin=true`)).toMatchObject({ status: UP });
        expect(received.some((packet) => packet.equals(Buffer.from("s3cret\0")))).toBe(true);
    });

    test.each([
        ["user:s3cret", "user=s3cret", "user"],
        ["user", "password=s3cret", "password"],
        ["user:s3cret", "host=s3cret.test", "host"],
        ["user:s3cret", "port=1", "port"],
        ["user:s3cret", "database=s3cret", "database"],
        ["", "charset=utf8mb4&password=s3cret&user=s3cret", "user, password"],
    ])("explains that the options of %p with ?%s belong in the address", async (login, query, names) => {
        const { address, received } = startServer(accept);
        const message = await failure(`mysql://${login}@${address}/shop?${query}`);
        expect(message).toBe(
            `Error: Database connection/query failed: The connection string sets ${names} after the "?". ` +
                "Login details, host, port and database belong in the address itself: mysql://host:port/database, with user:password@ before the host"
        );
        expect(message).not.toContain("s3cret");
        expect(received).toEqual([]);
    });
});
