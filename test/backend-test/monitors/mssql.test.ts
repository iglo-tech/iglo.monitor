import { afterEach, describe, expect, spyOn, test } from "bun:test";
import mssql from "mssql";
import { UP } from "@/constants";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { asClass } from "@/../test/prepared-checks";
import { eventually } from "@/../test/integration-test/contracts/monitor-checks";
import { mssqlCheck } from "@/server/monitor-types/mssql";
import {
    packetType,
    encryption,
    serverError,
    result,
    startServer,
    ucs2,
    stopStandIns,
} from "@/../test/integration-test/contracts/stand-ins/mssql";

afterEach(stopStandIns);

async function check(connectionString: string, values: { databaseQuery?: string; conditions?: string } = {}) {
    const heartbeat = { status: 0, msg: "" };
    const monitor = { databaseConnectionString: connectionString, conditions: "[]", timeout: 5, ...values };
    await asClass(mssqlCheck).check(monitor, heartbeat, {});
    return heartbeat;
}

/** The error that a check ends with, as it is shown. */
async function failure(...[databaseConnectionString, values]: Parameters<typeof check>) {
    try {
        await check(databaseConnectionString, values);
    } catch (error) {
        return `Error: ${describeConnectionError(error, secretsOfMonitor({ databaseConnectionString }))}`;
    }
    throw new Error("The check did not fail");
}

const login = (address: string, options = "Encrypt=false") =>
    `Server=${address};Database=shop;User Id=user;Password=s3cret;${options}`;

describe("MssqlMonitorType with a fake server", () => {
    // With a minimum size, the timer of an open pool never ends.
    test.each(["Encrypt=false", "Encrypt=false;Min Pool Size=1"])(
        "a stop during the query closes the pool of the driver with %s",
        async (options) => {
            const { address, received, openConnections } = startServer({ silence: "query" });
            using connects = spyOn(mssql.ConnectionPool.prototype, "connect");
            const stop = new AbortController();
            const monitor = {
                databaseConnectionString: login(address, options),
                databaseQuery: "SELECT 2",
                conditions: "[]",
            };
            const stopped = Promise.allSettled([asClass(mssqlCheck).check(monitor, {}, {}, stop.signal)]);
            expect(await eventually(() => received.some(({ body }) => body.includes(ucs2("SELECT 2"))))).toBe(true);
            const [pool] = connects.mock.contexts;
            const isClosed = () => Bun.deepMatch({ pool: null }, pool);
            expect(isClosed()).toBe(false);
            stop.abort();
            expect(await stopped).toMatchObject([{ status: "rejected" }]);
            expect(await eventually(isClosed)).toBe(true);
            expect(await eventually(() => openConnections() === 0)).toBe(true);
            // The driver can still be about to start one.
            let closed = 0;
            pool?.config.beforeConnect?.({ close: () => void closed++ });
            expect(closed).toBe(1);
        }
    );

    test("logs in with the user and database of the connection string, and counts the rows", async () => {
        const { address, received } = startServer({ answer: result(["name"], ["a"], ["b"]) });
        expect(await check(login(address), { databaseQuery: "SELECT name FROM users" })).toMatchObject({
            status: UP,
            msg: "Rows: 2",
        });
        const sent = received.find(({ type }) => type === packetType.login)?.body;
        expect(sent?.includes(ucs2("user"))).toBe(true);
        expect(sent?.includes(ucs2("shop"))).toBe(true);
        expect(received.at(-1)?.body.includes(ucs2("SELECT name FROM users"))).toBe(true);
    });

    test("compares a single value with the conditions", async () => {
        const { address } = startServer({ answer: result([""], ["42"]) });
        const condition = { type: "expression", andOr: "and", variable: "result", operator: "equals" };
        const values = (value: string) => ({ conditions: JSON.stringify([{ ...condition, value }]) });
        expect(await check(login(address), values("42"))).toMatchObject({ status: UP });
        expect(await failure(login(address), values("7"))).toContain(
            "Query result did not meet the specified conditions (42)"
        );
    });

    test("reports the error of a refused login", async () => {
        const { address } = startServer({ login: serverError(18_456, "Login failed for user 'user'.") });
        const message = await failure(login(address));
        expect(message).toBe("Error: Database connection/query failed: Login failed for user 'user'.");
    });

    test("shows the code instead of a text with a private value", async () => {
        const { address } = startServer({ login: serverError(18_456, "Refused: s3cret") });
        expect(await failure(login(address))).toBe(
            "Error: Database connection/query failed: Connection failed (ELOGIN)"
        );
    });

    test("a condition that is not met hides a private value in the result", async () => {
        const { address } = startServer({ answer: result([""], ["s3cret"]) });
        const condition = { type: "expression", andOr: "and", variable: "result", operator: "equals", value: "7" };
        const monitor = {
            databaseConnectionString: login(address),
            conditions: JSON.stringify([condition]),
            timeout: 5,
        };
        const caught: unknown = await asClass(mssqlCheck)
            .check(monitor, {}, {})
            .then(
                () => undefined,
                (error_: unknown) => error_
            );
        expect(describeConnectionError(caught, secretsOfMonitor(monitor))).toBe(
            "Query result did not meet the specified conditions ([hidden])"
        );
    });

    test("uses TLS by default, and verifies the certificate", async () => {
        const { address, received } = startServer({ mode: encryption.on });
        expect(await failure(login(address, ""))).toMatch(/certificate/);
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address, "TrustServerCertificate=true"))).toMatchObject({
            status: UP,
            msg: "Rows: 1",
        });
    });

    test("does not log in to a server without TLS unless the connection string turns encryption off", async () => {
        const { address, received } = startServer();
        const message =
            "Error: Database connection/query failed: The server does not offer TLS, but the connection must be " +
            "encrypted, which is the default. Only if the server really has no TLS, set Encrypt=false in the connection string.";
        expect(await failure(login(address, ""))).toBe(message);
        expect(await failure(login(address, "Encrypt=true;TrustServerCertificate=true"))).toBe(message);
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address))).toMatchObject({ status: UP });
    });

    test.each(["Connection Timeout", "Packet Size", "Max Pool Size"])(
        "refuses a %s that is not a number, without showing the value",
        async (option) => {
            const { address, received } = startServer();
            for (const value of [
                "<int>",
                "Password=s3cret",
                '"a\n1;s3cret"',
                "s3cret did not meet the specified conditions",
            ]) {
                const message = await failure(login(address, `Encrypt=false;${option}=${value}`));
                expect(message).toBe(
                    `Error: Database connection/query failed: The option "${option}" of the connection string must be a number. Correct it or remove it.`
                );
            }
            expect(received).toEqual([]);
        }
    );

    test.each([
        ["a numeric timeout", "Encrypt=false;Connection Timeout=30"],
        ["an empty timeout", "Encrypt=false;Connection Timeout="],
        ["a packet size and pool sizes", "Encrypt=no;Packet Size=4096;Max Pool Size=3;Min Pool Size=0"],
        ["an application name and intent", "Encrypt=false;Application Name=status page;ApplicationIntent=ReadOnly"],
        ["Trusted_Connection next to a login", "Encrypt=false;Trusted_Connection=yes"],
    ])("accepts %s", async (_name, options) => {
        const { address, received } = startServer();
        expect(await check(login(address, options))).toMatchObject({ status: UP, msg: "Rows: 1" });
        expect(received.find(({ type }) => type === packetType.login)?.body.includes(ucs2("user"))).toBe(true);
    });

    test.each([
        ["tcp: before the server", "Server=tcp:127.0.0.1,PORT;Uid=user;Pwd=s3cret", false],
        [
            "the names of other clients",
            "Data Source=127.0.0.1,PORT;Initial Catalog=shop;User Id=user;Password=s3cret",
            false,
        ],
        ["spaces around names and values", "server = 127.0.0.1,PORT ; user id = user ; password = 's3;cret'", false],
        ["a Windows domain before the user", String.raw`Server=127.0.0.1,PORT;User Id=CORP\user;Password=s3cret`, true],
    ])("accepts %s", async (_name, connectionString, windowsLogin) => {
        const { address, received } = startServer();
        const port = address.split(",")[1] ?? "";
        const message = await check(`${connectionString.replace("PORT", port)};Encrypt=false`);
        expect(message).toMatchObject({ status: UP, msg: "Rows: 1" });
        const sent = received.find(({ type }) => type === packetType.login)?.body;
        expect(sent?.includes("NTLMSSP")).toBe(windowsLogin);
        expect(sent?.includes(ucs2("user"))).toBe(!windowsLogin);
    });

    test.each([
        ["TrustServerCertificate", "true or false"],
        ["MultiSubnetFailover", "true or false"],
        ["UseUTC", "true or false"],
        ["Encrypt", "true, false or strict"],
    ])("refuses an unknown value of %s, without showing it", async (option, allowed) => {
        const { address, received } = startServer({ mode: encryption.on });
        for (const value of ["<Yes/No>", "<true/false>", "off", "flase", "s3cret"]) {
            expect(await failure(login(address, `${option}=${value}`))).toBe(
                `Error: Database connection/query failed: The option "${option}" of the connection string must be ${allowed}.`
            );
        }
        expect(received).toEqual([]);
    });

    test.each(["Encrypt=Mandatory", "Encrypt=TRUE", "Encrypt=", ""])("encrypts with %p", async (options) => {
        const { address, received } = startServer({ mode: encryption.on });
        expect(await failure(login(address, options))).toContain("set TrustServerCertificate=true");
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address, `${options};TrustServerCertificate=true`))).toMatchObject({ status: UP });
    });

    test.each(["Encrypt=False", "Encrypt=optional"])("does not ask for encryption with %s", async (options) => {
        const { address } = startServer();
        expect(await check(login(address, options))).toMatchObject({ status: UP });
    });

    test("names Encrypt when strict encryption fails", async () => {
        using server = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                data(socket) {
                    socket.end("this is not TLS");
                },
            },
        });
        const message = await failure(login(`127.0.0.1,${server.port}`, "Encrypt=strict;TrustServerCertificate=true"));
        expect(message).toContain("The connection string sets Encrypt=strict");
        expect(message).toContain("Encrypt=true works with every server that has TLS.");
    });

    test.each([
        "127.0.0.1,abc",
        "127.0.0.1,<port>",
        "tcp:127.0.0.1,0",
        "127.0.0.1,65536",
        "127.0.0.1,-1",
        "127.0.0.1,14x33",
        "127.0.0.1,",
        "127.0.0.1,bad\\",
    ])("refuses the port of %s", async (server) => {
        expect(await failure(login(server))).toBe(
            'Error: Database connection/query failed: The port after the comma in the option "Server" must be a number from 1 to 65535.'
        );
    });

    test.each([
        ["Encrypt", " strict ", "true, false or strict"],
        ["Encrypt", " false ", "true, false or strict"],
        ["Encrypt", " optional ", "true, false or strict"],
        ["TrustServerCertificate", " off ", "true or false"],
    ])("refuses %s with the quoted value %p, which the client reads as true", async (option, value, allowed) => {
        const { address, received } = startServer({ mode: encryption.on });
        for (const quoted of [`"${value}"`, `'${value}'`, `{${value}}`]) {
            expect(await failure(login(address, `${option}=${quoted}`))).toBe(
                `Error: Database connection/query failed: The option "${option}" of the connection string must be ${allowed}.`
            );
        }
        expect(received).toEqual([]);
    });

    test.each([
        "Server=ADDRESS;Connection Timeout=10;Timeout=bad",
        "Server=ADDRESS;Timeout=bad;Connect Timeout=10",
        "Server=ADDRESS;Timeout=bad;Connection Timeout=",
    ])("ignores a value that the client does not use in %s", async (options) => {
        const { address } = startServer();
        const connectionString = `${options.replace("ADDRESS", address)};User Id=user;Password=s3cret;Encrypt=false`;
        expect(await check(connectionString)).toMatchObject({ status: UP });
    });

    test.each([
        ["Data Source=127.0.0.1,bad", 'The port after the comma in the option "Data Source"'],
        ["Server=127.0.0.1,1433;Timeout=10;Connect Timeout=bad", 'The option "Connect Timeout"'],
    ])("names the option that the client uses in %s", async (connectionString, message) => {
        expect(await failure(connectionString)).toContain(message);
    });

    test.each([
        ["Data Source=ADDRESS;Server=quokka", "server"],
        ["Server=quokka;Data Source=ADDRESS", "server"],
        ["Address=ADDRESS;Network Address=quokka", "server"],
        ["Server=quokka;Server=ADDRESS", "server"],
        ["Server=ADDRESS; ; sErVeR = quokka", "server"],
        ['Server=ADDRESS;Application Name="a;""b";Server=quokka', "server"],
        ["Server=ADDRESS;Password=walrus;Uid=quokka", "user"],
        ["Server=ADDRESS;Database=shop;Initial Catalog=quokka", "database"],
    ])("refuses %s, which names something twice", async (options, name) => {
        const { address, received } = startServer();
        const connectionString = `${options.replace("ADDRESS", address)};User Id=user;Encrypt=false`;
        expect(await failure(connectionString)).toBe(
            `Error: Database connection/query failed: The connection string names the ${name} more than once. ` +
                "A value with a semicolon in it, such as a password, must be in quotes."
        );
        expect(received).toEqual([]);
    });

    test.each([`"a;Server=b"`, `'a;Server=b;''Server=c'`, "{a;Server=b;}};Server=c}", "a=Server=b", "==Server=b"])(
        "accepts the password %s",
        async (secret) => {
            const { address } = startServer();
            const connectionString = `Server=${address};User Id=user;Password=${secret};Encrypt=false`;
            expect(await check(connectionString)).toMatchObject({ status: UP });
        }
    );

    test("shows the error of a query about certificates as it is", async () => {
        const text = "The signing certificate has expired. Server did not negotiate encryption";
        const { address } = startServer({ answer: serverError(50_000, text), mode: encryption.on });
        const message = `Error: Database connection/query failed: ${text}`;
        expect(await failure(login(address, "TrustServerCertificate=true"))).toBe(message);
        const refused = startServer({ login: serverError(18_456, text) });
        expect(await failure(login(refused.address))).toBe(message);
    });

    test("reports a login reply that it cannot read", async () => {
        const { address } = startServer({ login: Buffer.from([1, 2, 3]) });
        expect(await failure(login(address))).toContain("Database connection/query failed: ");
    });

    test.each(["true", "yes", "1"])("skips the certificate check with TrustServerCertificate=%s", async (value) => {
        const { address } = startServer({ mode: encryption.on });
        expect(await check(login(address, `TrustServerCertificate=${value}`))).toMatchObject({ status: UP });
    });

    test.each(["false", "no", "0"])("checks the certificate with TrustServerCertificate=%s", async (value) => {
        const { address } = startServer({ mode: encryption.on });
        expect(await failure(login(address, `TrustServerCertificate=${value}`))).toMatch(/certificate/);
    });
});
