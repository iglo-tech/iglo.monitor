import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, otherUsername, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

const deleted = { ok: true, msg: "successDeleted", msgi18n: true };
const refused = (monitors: string) => ({
    ok: false,
    msg: `These monitors still use this remote browser: ${monitors}. Change them before you delete it.`,
});

// Nothing listens on port 1, so a check fails at once.
const addBrowser = async (url = "ws://127.0.0.1:1") =>
    number(record(await client.request("addRemoteBrowser", { name: "Remote", url }, null)).id);

async function add(values: Fields) {
    const payload = monitorPayload({ type: "real-browser", interval: 3600, active: false, ...values });
    const reply = record(await client.request("add", payload));
    expect(reply).toMatchObject({ ok: true });
    return number(reply.monitorID);
}

const browserOf = (id: number) => server.row("SELECT remote_browser FROM monitor WHERE id = ?", id)?.remote_browser;
const isStored = (browser: number) => server.query("SELECT id FROM remote_browser WHERE id = ?", browser).length > 0;
const usersOf = (browser: number) => server.query("SELECT id FROM monitor WHERE remote_browser = ?", browser).length;

test("a remote browser stays while a running or paused monitor uses it, also after a restart", async () => {
    let connections = 0;
    using remote = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open(socket) {
                connections++;
                socket.end();
            },
            data() {},
        },
    });
    const browser = await addBrowser(`ws://127.0.0.1:${remote.port}`);
    // The first check after a start also loads the code for browsers, which takes seconds on a busy machine.
    const running = await add({ name: "Running", remote_browser: browser, active: true, timeout: 40 });
    const paused = await add({ name: "Paused", remote_browser: browser });
    await until(() => connections > 0, "the running monitor did not connect", 45_000);

    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(refused("Running and Paused"));
    expect([isStored(browser), browserOf(running), browserOf(paused)]).toEqual([true, browser, browser]);

    await server.restart(() => {
        connections = 0;
    });
    client = await server.connect();
    await client.login();
    await until(() => connections > 0, "the monitor did not connect after the restart", 45_000);
    expect([browserOf(running), browserOf(paused)]).toEqual([browser, browser]);
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(refused("Running and Paused"));

    expect(await client.request("editMonitor", { id: paused, remote_browser: null })).toMatchObject({ ok: true });
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(refused("Running"));
    const second = await addBrowser();
    expect(await client.request("editMonitor", { id: running, remote_browser: second })).toMatchObject({ ok: true });
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(deleted);
    expect([isStored(browser), browserOf(running), browserOf(paused)]).toEqual([false, second, null]);
}, 150_000);

test("the refusal names five monitors and counts the others", async () => {
    const browser = await addBrowser();
    const names = ["One", "Two", "Three", "Four", "Five"];
    for (const name of names) {
        await add({ name, remote_browser: browser });
    }
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(refused("One, Two, Three, Four and Five"));
    await add({ name: "Six", remote_browser: browser });
    await add({ name: "Seven", remote_browser: browser });
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(
        refused("One, Two, Three, Four, Five and 2 more")
    );
});

test("a monitor of another account is counted without its name", async () => {
    const browser = await addBrowser();
    const id = await add({ name: "Secret", remote_browser: browser });
    await server.connectOtherAccount();
    server.execute(
        "UPDATE monitor SET user_id = (SELECT id FROM user WHERE username = ?) WHERE id = ?",
        otherUsername,
        id
    );
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(refused("1 of another account"));
    expect(browserOf(id)).toBe(browser);
});

test("a monitor that now has another type does not keep the remote browser", async () => {
    const browser = await addBrowser();
    const id = await add({ name: "Changed", remote_browser: browser });
    expect(await client.request("editMonitor", { id, type: "manual" })).toMatchObject({ ok: true });
    expect(browserOf(id)).toBe(browser);
    expect(await client.request("deleteRemoteBrowser", browser)).toEqual(deleted);
    expect([isStored(browser), browserOf(id)]).toEqual([false, null]);
});

test("a monitor saved during the delete keeps the remote browser, or is refused", async () => {
    const outcomes = [];
    for (let turn = 0; turn < 10; turn++) {
        const browser = await addBrowser();
        const payload = monitorPayload({ type: "real-browser", active: false, remote_browser: browser });
        const requests = [() => client.request("deleteRemoteBrowser", browser), () => client.request("add", payload)];
        const started = (turn % 2 ? requests : [...requests].reverse()).map((request) => request());
        const replies = (await Promise.all(started)).map((reply) => record(reply).ok === true);
        outcomes.push({
            accepted: replies.filter(Boolean).length,
            used: usersOf(browser) === (isStored(browser) ? 1 : 0),
        });
    }
    expect(outcomes).toEqual(outcomes.map(() => ({ accepted: 1, used: true })));
});
