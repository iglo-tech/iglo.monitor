import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import type { Client, Fields } from "./harness";
import { checkOnce, DOWN, PATIENT, everythingShown, refusedPort, StandIn, UP, withoutTime } from "./monitor-checks";
import { startServer as startMongo, stopStandIns as stopMongo } from "./stand-ins/mongodb";
import { startServer as startMssql, stopStandIns as stopMssql, serverError } from "./stand-ins/mssql";
import { error as mysqlError, ok, startServer as startMysql, stopStandIns as stopMysql } from "./stand-ins/mysql";
import { postgresStandIn } from "./stand-ins/postgres";
import { redisStandIn } from "./stand-ins/redis";

setDefaultTimeout(60_000);

const password = "s3cret-Passw0rd";
const wrongPassword = "wr0ng-Passw0rd";

let server: ContractServer;
let client: Client;
/** Every result of every check, for the search for a password. */
const shown: Array<unknown> = [];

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
    shown.push(result);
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
        using wrong = new StandIn({ data: (socket) => void socket.end("HTTP/1.1 400 Bad Request\r\n\r\n") });
        expect(await down(wrong.port)).toMatchSnapshot();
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

const mysqlAt = (address: string) => ({
    type: "mysql",
    databaseConnectionString: `mysql://user@${address}/shop`,
    radiusPassword: password,
});

test("mysql: up, and a refused login", async () => {
    const open = startMysql(() => [ok]);
    const closed = startMysql(() => [mysqlError(1045, "Access denied for user 'user'")]);
    expect(await check(mysqlAt(open.address))).toEqual({ status: UP, msg: "Rows: 1" });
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
    const refused = await check(mssqlAt(closed.address));
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot();
});

test("mongodb: up, and a refused login", async () => {
    const open = await startMongo();
    const closed = await startMongo({ reply: { ok: 0, code: 18, errmsg: "Authentication failed." } });
    const up = await check({ type: "mongodb", databaseConnectionString: `mongodb://127.0.0.1:${open.port}/shop` });
    expect(up.status).toBe(UP);
    expect(up.msg).toMatchSnapshot("up");
    const refused = await check({
        type: "mongodb",
        databaseConnectionString: `mongodb://user:${password}@127.0.0.1:${closed.port}/shop`,
    });
    expect(refused.status).toBe(DOWN);
    expect(refused.msg).toMatchSnapshot("refused");
});

test("no password is in a heartbeat or in the output of the server", () => {
    const all = everythingShown(server, shown);
    expect(all).not.toContain(password);
    expect(all).not.toContain(wrongPassword);
});
