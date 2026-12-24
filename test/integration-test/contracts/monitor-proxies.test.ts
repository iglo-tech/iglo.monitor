import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, otherUsername, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const DOWN = 0;
const UP = 1;
const ok = { ok: true };
type Way = "direct" | "first" | "second";

let server: ContractServer;
let client: Client;
let stranger: Client;
/** The ways in which each path was requested, in order. */
let ways: Map<string, Array<Way>>;

const take = (way: Way, url: string) => {
    const { pathname } = new URL(url);
    ways.set(pathname, [...(ways.get(pathname) ?? []), way]);
    return new Response("ok");
};
const listen = (way: Way) => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => take(way, request.url) });
const proxies = { first: listen("first"), second: listen("second") };

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    stranger = await server.connectOtherAccount();
});

beforeEach(() => {
    ways = new Map();
    server.outbound.respond = ({ url }) => take("direct", url);
});

afterEach(async () => {
    for (const each of [client, stranger]) {
        for (const { id } of server.query("SELECT id FROM monitor")) {
            await each.request("deleteMonitor", id, false);
        }
        for (const { id } of server.query("SELECT id FROM proxy")) {
            await each.request("deleteProxy", id);
        }
    }
});

afterAll(async () => {
    await server?.dispose();
    await Promise.all(Object.values(proxies).map((proxy) => proxy.stop(true)));
});

const definition = (way: "first" | "second", values: Fields = {}) => ({
    protocol: "http",
    host: "127.0.0.1",
    port: proxies[way].port,
    auth: false,
    active: true,
    default: false,
    applyExisting: false,
    ...values,
});

async function saveProxy(from: Client, values: Fields, id: number | null = null) {
    const reply = record(await from.request("addProxy", values, id));
    expect(reply).toMatchObject(ok);
    return number(reply.id);
}

/** Runs SQL while the server runs. */
function write(sql: string) {
    const database = new Database(server.databasePath, { strict: true });
    database.run("PRAGMA busy_timeout = 5000");
    database.run(sql);
    database.close();
}

/** Adds a monitor that checks every second. The product allows no interval below 20 seconds, so the test stores it. */
async function add(from: Client, path: string, proxyId: number | null) {
    const values = { url: `http://target.test${path}`, proxyId, active: false };
    const id = number(record(await from.request("add", monitorPayload(values))).monitorID);
    write(`UPDATE monitor SET interval = 1 WHERE id = ${id}`);
    expect(await from.request("resumeMonitor", id)).toMatchObject(ok);
    return id;
}

const countChecks = (path: string) => ways.get(path)?.length ?? 0;

/** The way of the next check of each path that starts from now on. */
async function nextWays(...paths: Array<string>) {
    // A check that has started may still go the old way.
    const before = paths.map(countChecks);
    await until(
        () => paths.every((path, index) => countChecks(path) >= before[index] + 2),
        "two checks of each monitor"
    );
    return Object.fromEntries(paths.map((path) => [path, ways.get(path)?.at(-1)]));
}

const storedProxy = (id: number) => server.row("SELECT proxy_id FROM monitor WHERE id = ?", id).proxy_id;

/** One monitor for each proxy, one without, and one of another account with its own proxy. */
async function addMonitors() {
    const first = await saveProxy(client, definition("first"));
    const second = await saveProxy(client, definition("second"));
    const foreign = await saveProxy(stranger, definition("second"));
    const ids = {
        first: await add(client, "/first", first),
        second: await add(client, "/second", second),
        none: await add(client, "/none", null),
        foreign: await add(stranger, "/foreign", foreign),
    };
    const paths = ["/first", "/second", "/none", "/foreign"];
    expect(await nextWays(...paths)).toEqual({
        "/first": "first",
        "/second": "second",
        "/none": "direct",
        "/foreign": "second",
    });
    return { first, second, foreign, ids, paths };
}

test("deleting a proxy takes it from the monitors that used it, and all others keep theirs", async () => {
    const { first, second, foreign, ids, paths } = await addMonitors();
    const mark = client.mark();
    expect(await client.request("deleteProxy", second)).toMatchObject(ok);
    const [monitors] = await client.next(mark, "monitorList");
    expect(record(monitors)).toMatchObject({ [ids.first]: { proxyId: first }, [ids.second]: { proxyId: null } });
    const expected = {
        "/first": "first",
        "/second": "direct",
        "/none": "direct",
        "/foreign": "second",
    } satisfies Record<string, Way>;
    expect(await nextWays(...paths)).toEqual(expected);
    expect(Object.values(ids).map(storedProxy)).toEqual([first, null, null, foreign]);
    // What the form shows.
    expect(await client.request("getMonitor", ids.second)).toMatchObject({ monitor: { proxyId: null } });

    for (const each of [client, stranger]) {
        each.close();
    }
    await server.restart();
    client = await server.connect();
    await client.login();
    stranger = await server.connect();
    await stranger.login(otherUsername);
    expect(await nextWays(...paths)).toEqual(expected);
});

test("a proxy that is applied to all monitors is used by every running monitor of the account", async () => {
    const { second, foreign, ids, paths } = await addMonitors();
    await saveProxy(client, definition("second", { applyExisting: true }), second);
    expect(await nextWays(...paths)).toEqual({
        "/first": "second",
        "/second": "second",
        "/none": "second",
        "/foreign": "second",
    });
    expect(Object.values(ids).map(storedProxy)).toEqual([second, second, second, foreign]);
});

test.each([
    ["deleted", "DELETE ON proxy"],
    ["applied to all monitors", "UPDATE ON monitor WHEN NEW.id = (SELECT MAX(id) FROM monitor WHERE user_id = 1)"],
])("a proxy that cannot be %s changes nothing, also not for running monitors", async (change, writes) => {
    const { first, second, foreign, ids, paths } = await addMonitors();
    const before = await nextWays(...paths);
    write(`CREATE TRIGGER refused BEFORE ${writes} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    const reply =
        change === "deleted"
            ? await client.request("deleteProxy", second)
            : await client.request("addProxy", definition("second", { applyExisting: true, default: true }), first);
    write("DROP TRIGGER refused");
    expect(reply).toEqual({ ok: false, msg: expect.stringContaining("injected failure") });
    expect(await nextWays(...paths)).toEqual(before);
    expect(Object.values(ids).map(storedProxy)).toEqual([first, second, null, foreign]);
    expect(server.row('SELECT port, "default" AS chosen FROM proxy WHERE id = ?', first)).toEqual({
        port: proxies.first.port,
        chosen: 0,
    });
});

test("a change of a proxy counts from the next check, and a new default changes no monitor", async () => {
    const proxy = await saveProxy(client, definition("first"));
    const id = await add(client, "/edited", proxy);
    expect(await nextWays("/edited")).toEqual({ "/edited": "first" });
    await saveProxy(client, definition("second"), proxy);
    expect(await nextWays("/edited")).toEqual({ "/edited": "second" });
    await saveProxy(client, definition("first", { default: true }));
    expect(await nextWays("/edited")).toEqual({ "/edited": "second" });

    // Without its proxy a monitor goes down. It never goes the direct way instead.
    const disabled = client.mark();
    const isBeat = ([beat]: Array<unknown>, status: number) =>
        record(beat).monitorID === id && record(beat).status === status;
    await saveProxy(client, definition("second", { active: false }), proxy);
    const [down] = await client.next(disabled, "heartbeat", (args) => isBeat(args, DOWN));
    expect(down).toMatchObject({ msg: "Assigned proxy is inactive" });
    const enabled = client.mark();
    await saveProxy(client, definition("second"), proxy);
    await client.next(enabled, "heartbeat", (args) => isBeat(args, UP));
    expect(await nextWays("/edited")).toEqual({ "/edited": "second" });
    expect(ways.get("/edited")).not.toContain("direct");
});
