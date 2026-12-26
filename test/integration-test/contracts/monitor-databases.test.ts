import type { Socket } from "bun";
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import type { Client, Fields } from "./harness";
import {
    checkBeat,
    checkOnce,
    eventually,
    DOWN,
    PATIENT,
    expectNoSecret,
    refusedPort,
    StandIn,
    UP,
    within,
    withoutTime,
} from "./monitor-checks";
import { sockets, startServer as startMongo, stopStandIns as stopMongo } from "./stand-ins/mongodb";
import {
    result as mssqlTable,
    serverError,
    startServer as startMssql,
    stopStandIns as stopMssql,
} from "./stand-ins/mssql";
import {
    error as mysqlError,
    ok,
    startServer as startMysql,
    stopStandIns as stopMysql,
    table as mysqlTable,
} from "./stand-ins/mysql";
import { stubCertificate } from "./outbound-stub";
import { postgresStandIn } from "./stand-ins/postgres";
import { redisStandIn } from "./stand-ins/redis";

setDefaultTimeout(60_000);

const password = "s3cret-Passw0rd";
const wrongPassword = "wr0ng-Passw0rd";

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterEach(() => {
    stopMongo();
    stopMssql();
    stopMysql();
});

afterAll(() => server?.dispose());

async function check(values: Fields) {
    const result = await checkOnce(client, { timeout: PATIENT, ...values });
    expectNoSecret(server, result, [password, wrongPassword]);
    return result;
}

/** What each type needs to reach a server on a port, with a password. */
const databases: Array<[string, (port: number, secret: string) => Fields]> = [
    ["postgres", (port, secret) => ({ databaseConnectionString: `postgres://user:${secret}@127.0.0.1:${port}/shop` })],
    [
        "mysql",
        (port, secret) => ({
            databaseConnectionString: `mysql://user@127.0.0.1:${port}/shop`,
            radiusPassword: secret,
        }),
    ],
    [
        "sqlserver",
        (port, secret) => ({
            databaseConnectionString: `Server=127.0.0.1,${port};Database=shop;User Id=user;Password=${secret};Encrypt=false`,
        }),
    ],
    ["mongodb", (port, secret) => ({ databaseConnectionString: `mongodb://user:${secret}@127.0.0.1:${port}/shop` })],
    ["redis", (port, secret) => ({ databaseConnectionString: `redis://:${secret}@127.0.0.1:${port}` })],
    [
        "oracledb",
        (port, secret) => ({
            databaseConnectionString: `127.0.0.1:${port}/XEPDB1`,
            basic_auth_user: "user",
            basic_auth_pass: secret,
        }),
    ],
];

describe.each(databases)("%s", (type, settings) => {
    const down = async (port: number, values: Fields = {}) => {
        // MySQL and MongoDB only give up at the timeout, so it cannot be a long one.
        const result = await check({ type, ...settings(port, password), timeout: 5, ...values });
        expect(result.status).toBe(DOWN);
        return withoutTime(result.msg)
            .replaceAll(String(port), "<port>")
            .replaceAll(/CONNECTION_ID=[^)]+/g, "CONNECTION_ID=<id>");
    };

    test("a refused connection is down", async () => {
        expect(await down(refusedPort())).toMatchSnapshot();
    });

    test("a server that never answers is down at the timeout, and the connection is closed", async () => {
        using silent = new StandIn();
        expect(await down(silent.port, { timeout: 1 })).toMatchSnapshot();
        expect(await silent.allClosed()).toBe(true);
    });

    test("an answer of another protocol is down, and the connection is closed", async () => {
        let answered = false;
        const answer = (socket: Socket<undefined>) => {
            socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
            answered = true;
        };
        // A MySQL server speaks first.
        using wrong = new StandIn(type === "mysql" ? { open: answer } : { data: answer });
        const message = await down(wrong.port);
        if (type === "oracledb") {
            // The library notices the end of the file or the reset first, at random.
            expect(message).toMatch(/NJS-521|NJS-501/);
        } else {
            expect(message).toMatchSnapshot();
        }
        expect(answered).toBe(true);
        expect(await wrong.allClosed()).toBe(true);
    });
});

test("postgres: up, and a wrong password", async () => {
    using target = postgresStandIn(password);
    const values = (secret: string) => ({
        type: "postgres",
        databaseConnectionString: `postgres://user:${secret}@127.0.0.1:${target.port}/shop`,
    });
    expect(await check(values(password))).toEqual({ status: UP, msg: "" });
    const refused = await check(values(wrongPassword));
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot();
    expect(await target.allClosed()).toBe(true);
});

test("redis: a certificate is checked unless the monitor ignores it", async () => {
    using target = redisStandIn(password, undefined, true, stubCertificate);
    const databaseConnectionString = `rediss://:${password}@127.0.0.1:${target.port}`;
    const refused = await check({ type: "redis", databaseConnectionString });
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatch(/certificate/i);
    expect(await check({ type: "redis", databaseConnectionString, ignoreTls: true })).toEqual({
        status: UP,
        msg: "PONG",
    });
});

test("postgres: the address decides about TLS", async () => {
    using target = postgresStandIn(password);
    const statusWith = async (ssl: boolean) => {
        const databaseConnectionString = `postgres://user:${password}@127.0.0.1:${target.port}/shop?ssl=${ssl}`;
        return (await check({ type: "postgres", databaseConnectionString })).status;
    };
    expect(await statusWith(false)).toBe(UP);
    // The server has no TLS.
    expect(await statusWith(true)).toBe(DOWN);
});

test("mongodb: an answer that is not ok is down", async () => {
    const { port } = await startMongo({ reply: { ok: 2 } });
    const databaseConnectionString = `mongodb://127.0.0.1:${port}/shop`;
    expect((await check({ type: "mongodb", databaseConnectionString })).status).toBe(DOWN);
});

test("redis: up, and a wrong password", async () => {
    using target = redisStandIn(password);
    const values = (secret: string) => ({
        type: "redis",
        databaseConnectionString: `redis://:${secret}@127.0.0.1:${target.port}`,
    });
    expect(await check(values(password))).toEqual({ status: UP, msg: "PONG" });
    const refused = await check(values(wrongPassword));
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot();
    expect(await target.allClosed()).toBe(true);
});

test("postgres: sends the query of the monitor, or one of its own", async () => {
    const queries: Array<string> = [];
    using target = postgresStandIn(password, { onQuery: (query) => void queries.push(query) });
    const databaseConnectionString = `postgres://user:${password}@127.0.0.1:${target.port}/shop`;
    for (const databaseQuery of ["SELECT 2", "", "  ", null]) {
        const result = await check({ type: "postgres", databaseConnectionString, databaseQuery });
        expect(result).toEqual({ status: UP, msg: "" });
    }
    expect(queries).toEqual(["SELECT 2", "SELECT 1", "SELECT 1", "SELECT 1"]);
});

test("postgres: an empty password is refused before the server is asked", async () => {
    using target = postgresStandIn(password);
    const databaseConnectionString = `postgres://user:@127.0.0.1:${target.port}/shop`;
    expect(await check({ type: "postgres", databaseConnectionString })).toEqual({
        status: DOWN,
        msg: "Password is undefined.",
    });
    expect(target.accepted).toBe(0);
});

/** The message of a check that gets no answer. */
const silence = async (type: string, databaseConnectionString: string) => {
    const { status, msg } = await within(4, () => check({ type, databaseConnectionString, timeout: 1 }));
    expect(status).toBe(DOWN);
    return withoutTime(msg);
};

test("a server that is silent after the login is down at the timeout, and the connection is closed", async () => {
    using postgres = postgresStandIn(password, { isAnswering: false });
    using redis = redisStandIn(password, undefined, false);
    const mongo = await startMongo({ replyDelay: Infinity });
    expect(await silence("postgres", `postgres://user:${password}@127.0.0.1:${postgres.port}/shop`)).toBe(
        "Query read timeout"
    );
    expect(await silence("redis", `redis://:${password}@127.0.0.1:${redis.port}`)).toBe(
        "Socket timeout timeout. Expecting data, but didn't receive any in <time>ms."
    );
    expect(await silence("mongodb", `mongodb://127.0.0.1:${mongo.port}/shop`)).toBe("MongoDB monitor timed out");
    expect(await postgres.allClosed()).toBe(true);
    expect(await redis.allClosed()).toBe(true);
    expect(await eventually(() => sockets.size === 0)).toBe(true);
});

const mysqlAt = (address: string) => ({
    type: "mysql",
    databaseConnectionString: `mysql://user@${address}/shop`,
    radiusPassword: password,
});

test("mysql: up, and a refused login", async () => {
    const open = startMysql(() => [ok]);
    const closed = startMysql(() => [mysqlError(1045, "Access denied for user 'user'")]);
    expect(await check(mysqlAt(open.address))).toEqual({ status: UP, msg: "Rows: 1" });
    expect(await eventually(() => open.openConnections() === 0)).toBe(true);
    const refused = await check(mysqlAt(closed.address));
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot();
});

const mssqlAt = (address: string) => ({
    type: "sqlserver",
    databaseConnectionString: `Server=${address};Database=shop;User Id=user;Password=${password};Encrypt=false`,
});

test("sqlserver: up, and a refused login", async () => {
    const open = startMssql();
    const closed = startMssql({ login: serverError(18_456, "Login failed for user 'user'.") });
    expect(await check(mssqlAt(open.address))).toEqual({ status: UP, msg: "Rows: 1" });
    expect(await eventually(() => open.openConnections() === 0)).toBe(true);
    const refused = await check(mssqlAt(closed.address));
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot();
});

test("mysql, sqlserver: send the query of the monitor, or one of their own", async () => {
    for (const [databaseQuery, sent] of [
        ["SELECT 2", "SELECT 2"],
        ["", "SELECT 1"],
        ["  ", "SELECT 1"],
        [null, "SELECT 1"],
    ] as const) {
        const mysql = startMysql(() => [ok]);
        const mssql = startMssql();
        expect((await check({ ...mysqlAt(mysql.address), databaseQuery })).status).toBe(UP);
        expect((await check({ ...mssqlAt(mssql.address), databaseQuery })).status).toBe(UP);
        expect(await eventually(() => mysql.received.length > 2)).toBe(true);
        const [, query, goodbye] = mysql.received;
        expect(query?.toString()).toEndWith(sent);
        expect(goodbye).toEqual(Buffer.from([1]));
        expect(mssql.received.at(-1)?.body.toString("utf16le")).toEndWith(sent);
    }
});

test("mysql, sqlserver: silent after the login is down at the timeout, and the connection is closed", async () => {
    const mysql = startMysql(() => [ok], { result: [] });
    const mssql = startMssql({ silence: "query" });
    for (const values of [mysqlAt(mysql.address), mssqlAt(mssql.address)]) {
        for (const conditions of [[], [expression("equals", "1")]]) {
            const { status, msg } = await within(4, () => check({ ...values, conditions, timeout: 1 }));
            expect(status).toBe(DOWN);
            expect(withoutTime(msg)).toMatchSnapshot(values.type);
        }
    }
    expect(await eventually(() => mysql.openConnections() + mssql.openConnections() === 0)).toBe(true);
});

test("mysql: a check that ends at the timeout does not wait for a goodbye", async () => {
    const { address } = startMysql(() => [ok], { result: [] });
    const { status, ping } = await checkBeat(client, { ...mysqlAt(address), timeout: 2 });
    expect(status).toBe(DOWN);
    expect(ping).toBeWithin(1900, 2900);
});

test("sqlserver: the query gets the time that the login has left", async () => {
    const { address } = startMssql({ silence: "query", loginDelay: 300 });
    const { status, msg } = await check({ ...mssqlAt(address), timeout: 2 });
    expect(status).toBe(DOWN);
    const [, limit] = /Request failed to complete in (\d+)ms/.exec(msg) ?? [];
    expect(Number(limit)).toBeWithin(1, 1750);
});

test("sqlserver: a server that freezes after the login is down one second after the timeout at the latest", async () => {
    const frozen = startMssql({ silence: "frozen" });
    const { status, msg } = await within(4, () => check({ ...mssqlAt(frozen.address), timeout: 1 }));
    expect(status).toBe(DOWN);
    expect(msg).toBe("Database connection/query failed: MSSQL monitor timed out");
    expect(await eventually(() => frozen.openConnections() === 0)).toBe(true);
});

test("sqlserver: a piece of a password without quotes is not taken for the server, the user or the database", async () => {
    const target = startMssql();
    for (const option of ["Server", "Data Source", "User Id", "Database"]) {
        const databaseConnectionString =
            `Server=${target.address};Database=shop;User Id=user;` +
            `Password=${password};${option}=${wrongPassword};Encrypt=false`;
        const { status, msg } = await check({ type: "sqlserver", databaseConnectionString });
        expect(status).toBe(DOWN);
        expect(msg).toContain("more than once. A value with a semicolon in it, such as a password, must be in quotes.");
    }
    expect(target.received).toEqual([]);
});

test("mongodb: up, and a refused login", async () => {
    const open = await startMongo();
    const closed = await startMongo({ reply: { ok: 0, code: 18, errmsg: "Authentication failed." } });
    const up = await check({ type: "mongodb", databaseConnectionString: `mongodb://127.0.0.1:${open.port}/shop` });
    expect(up.status).toBe(UP);
    expect(up.msg).toMatchSnapshot("up");
    expect(await eventually(() => sockets.size === 0)).toBe(true);
    const refused = await check({
        type: "mongodb",
        databaseConnectionString: `mongodb://user:${password}@127.0.0.1:${closed.port}/shop`,
    });
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot("refused");
});

test("postgres, mongodb: the server is told that the client leaves", async () => {
    let goodbyes = 0;
    using postgres = postgresStandIn(password, { onGoodbye: () => void goodbyes++ });
    const mongo = await startMongo();
    const postgresAddress = `postgres://user:${password}@127.0.0.1:${postgres.port}/shop`;
    const mongoAddress = `mongodb://127.0.0.1:${mongo.port}/shop`;
    expect((await check({ type: "postgres", databaseConnectionString: postgresAddress })).status).toBe(UP);
    expect((await check({ type: "mongodb", databaseConnectionString: mongoAddress })).status).toBe(UP);
    expect(await eventually(() => goodbyes > 0 && mongo.commands.length > 1)).toBe(true);
    expect(goodbyes).toBe(1);
    expect(mongo.commands.map((command) => Object.keys(command)[0])).toEqual(["ping", "endSessions"]);
});

type Expression = { type: "expression"; andOr: string; variable: string; operator: string; value: string };
type Condition = Expression | { type: "group"; andOr: string; children: Array<Condition> };

const expression = (operator: string, value: string, andOr = "and"): Expression => ({
    type: "expression",
    andOr,
    variable: "result",
    operator,
    value,
});
const group = (andOr: string, ...children: Array<Condition>): Condition => ({ type: "group", andOr, children });

/** The databases whose stand-ins can answer a query with any table. */
const tables: Array<[string, (columns: Array<string>, ...rows: Array<Array<string>>) => Fields]> = [
    ["mysql", (columns, ...rows) => mysqlAt(startMysql(() => [ok], { result: mysqlTable(columns, ...rows) }).address)],
    ["sqlserver", (columns, ...rows) => mssqlAt(startMssql({ answer: mssqlTable(columns, ...rows) }).address)],
];

describe.each(tables)("%s with conditions", (_type, answering) => {
    const met = { status: UP, msg: "Query did meet specified conditions" };
    const notMet = { status: DOWN, msg: "Query result did not meet the specified conditions (shop-42)" };

    test.each<[string, boolean, Array<Condition>]>([
        ["equals", true, [expression("equals", "shop-42")]],
        ["equals", false, [expression("equals", "shop")]],
        ["not_equals", true, [expression("not_equals", "shop")]],
        ["not_equals", false, [expression("not_equals", "shop-42")]],
        ["contains", true, [expression("contains", "p-4")]],
        ["contains", false, [expression("contains", "p-5")]],
        ["not_contains", true, [expression("not_contains", "p-5")]],
        ["not_contains", false, [expression("not_contains", "p-4")]],
        ["starts_with", true, [expression("starts_with", "shop")]],
        ["starts_with", false, [expression("starts_with", "42")]],
        ["not_starts_with", true, [expression("not_starts_with", "42")]],
        ["not_starts_with", false, [expression("not_starts_with", "shop")]],
        ["ends_with", true, [expression("ends_with", "42")]],
        ["ends_with", false, [expression("ends_with", "shop")]],
        ["not_ends_with", true, [expression("not_ends_with", "shop")]],
        ["not_ends_with", false, [expression("not_ends_with", "42")]],
        ["and", false, [expression("contains", "shop"), expression("contains", "43")]],
        ["or", true, [expression("contains", "43"), expression("contains", "shop", "or")]],
        // From left to right, without a precedence of "and".
        [
            "or before and",
            false,
            [expression("contains", "shop"), expression("contains", "42", "or"), expression("equals", "")],
        ],
        [
            "a group",
            true,
            [
                expression("contains", "shop"),
                group("and", expression("equals", ""), expression("contains", "42", "or")),
            ],
        ],
        ["a group that is not met", false, [expression("contains", "shop"), group("and", expression("equals", ""))]],
        // Without the group it would be met.
        [
            "or inside a group",
            false,
            [expression("equals", ""), group("and", expression("equals", ""), expression("contains", "42", "or"))],
        ],
        ["a group after or", true, [expression("equals", ""), group("or", expression("contains", "42"))]],
    ])("%s decides: %p", async (_name, isMet, conditions) => {
        expect(await check({ ...answering(["value"], ["shop-42"]), conditions })).toEqual(isMet ? met : notMet);
    });

    test.each<[string, Array<Condition>]>([
        ["an unknown operator", [expression("resembles", "shop")]],
        ["an unknown variable", [{ ...expression("equals", "shop"), variable: "record" }]],
        ["an empty group", [group("and")]],
    ])("%s is down", async (_name, conditions) => {
        const result = await check({ ...answering(["value"], ["shop-42"]), conditions });
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot();
    });

    test("entries of an unknown type are ignored, and with no others there are no conditions", async () => {
        const unknown = { type: "future" };
        const values = answering(["value"], ["shop-42"]);
        expect(await check({ ...values, conditions: [unknown] })).toEqual({ status: UP, msg: "Rows: 1" });
        expect(await check({ ...values, conditions: [unknown, expression("equals", "shop")] })).toEqual(notMet);
    });

    test.each<[string, Array<string>, Array<Array<string>>]>([
        ["no row", ["value"], []],
        ["two rows", ["value"], [["1"], ["2"]]],
        ["two columns", ["first", "second"], [["1", "2"]]],
    ])("a result of %s is down only with a condition", async (_name, columns, rows) => {
        const values = answering(columns, ...rows);
        expect(await check(values)).toEqual({ status: UP, msg: `Rows: ${rows.length}` });
        const result = await check({ ...values, conditions: [expression("equals", "1")] });
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot();
    });

    test("a result that holds the password is not shown", async () => {
        const values = answering(["value"], [`is ${password}`]);
        const result = await check({ ...values, conditions: [expression("equals", "1")] });
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot();
    });
});

test("mongodb: the result decides with a query and an expected value", async () => {
    const { port, commands } = await startMongo({ reply: { ok: 1, shop: { orders: 42 } } });
    const query = (values: Fields) =>
        check({
            type: "mongodb",
            databaseConnectionString: `mongodb://127.0.0.1:${port}/shop`,
            databaseQuery: '{"dbStats": 1}',
            ...values,
        });
    expect((await query({ jsonPath: "shop.orders" })).status).toBe(UP);
    expect(commands.at(0)).toMatchObject({ dbStats: 1 });
    const results = {
        query: await query({ jsonPath: "shop.orders" }),
        "a query without a result": await query({ jsonPath: "shop.visitors" }),
        "a query that cannot be read": await query({ jsonPath: "shop.(" }),
        "the expected value": await query({ jsonPath: "shop.orders", expectedValue: "42" }),
        "another value": await query({ jsonPath: "shop.orders", expectedValue: "43" }),
        "another value without a query": await query({ expectedValue: "43" }),
        "a command that is no object": await query({ databaseQuery: "[1]" }),
    };
    expect(results).toMatchSnapshot();
    expect(await eventually(() => sockets.size === 0)).toBe(true);
});

test("a failed check has a response time only for the databases with conditions", async () => {
    const timed: Record<string, boolean> = {};
    for (const [type, settings] of databases) {
        const beat = await checkBeat(client, { type, ...settings(refusedPort(), password), timeout: 5 });
        expect(beat.status).toBe(DOWN);
        timed[type] = typeof beat.ping === "number";
    }
    expect(timed).toEqual({
        postgres: false,
        mysql: true,
        sqlserver: true,
        mongodb: false,
        redis: false,
        oracledb: true,
    });
});

/** No part of it is a word that a message could have by itself. */
const parts = ["alph4", "br4vo", "ch4rlie"];
const separators = ["@", ":", "/", "?", "#", "&", "%", ";", "=", "+", " ", '"', "'", "{", "}", "\\", "[", ","];

const portOf = (address: string) => Number(address.split(/[:,]/).at(-1));

/** Servers that refuse a login with a text that has the password in it. There is none for Oracle. */
const repeating: Array<[string, (secret: string, opened: DisposableStack) => number | Promise<number>]> = [
    ["postgres", (secret, opened) => opened.use(postgresStandIn("", { login: secret })).port],
    ["mysql", (secret) => portOf(startMysql(() => [mysqlError(1045, `No access with ${secret}`)]).address)],
    ["sqlserver", (secret) => portOf(startMssql({ login: serverError(18_456, `No access with ${secret}`) }).address)],
    ["mongodb", async (secret) => (await startMongo({ reply: { ok: 0, errmsg: `No access with ${secret}` } })).port],
    ["redis", (secret, opened) => opened.use(redisStandIn("", `ERR No access with ${secret}`)).port],
    ["oracledb", refusedPort],
];

test.each(repeating)("%s: a secret that is left from another type is not shown", async (type, start) => {
    using opened = new DisposableStack();
    const secrets = ["left-bearer-1", "left-push-2", "left-mqtt-3", "left-oauth-4", "left-header-5", "left-radius-6"];
    const [bearer_token, pushToken, mqttPassword, oauth_client_secret, header, radiusSecret] = secrets;
    const leftovers = {
        bearer_token,
        pushToken,
        mqttPassword,
        oauth_client_secret,
        radiusSecret,
        headers: JSON.stringify({ Authorization: header }),
    };
    for (const secret of secrets) {
        const port = await start(secret, opened);
        const settings = new Map(databases).get(type)?.(port, password);
        const result = await checkOnce(client, { type, ...settings, ...leftovers, timeout: 5 });
        expect(result.status).toBe(DOWN);
        expectNoSecret(server, result, secrets);
    }
});

test.each(repeating)("%s: a password with special characters is not shown", async (type, start) => {
    using opened = new DisposableStack();
    const settings = new Map(databases).get(type);
    const refuse = async (repeated: string, secret: string) => {
        const port = await start(repeated, opened);
        const result = await checkOnce(client, { type, ...settings?.(port, secret), timeout: 5 });
        expect(result.status).toBe(DOWN);
        expectNoSecret(server, result, parts);
    };
    await Promise.all(separators.map((separator) => refuse(parts.join(separator), parts.join(separator))));
    const all = parts.join(separators.join(""));
    // In an address, the driver decodes it.
    await refuse(
        ["postgres", "mongodb", "redis"].includes(type) ? all : encodeURIComponent(all),
        encodeURIComponent(all)
    );
});
