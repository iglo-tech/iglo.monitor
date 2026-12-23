import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, string, until, within } from "./harness";
import type { Client, Fields } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

// A walk that never ends blocks the whole server, so every wait has a limit and cleanup kills the process.
const request = async (event: string, ...args: Array<unknown>) =>
    record(await within(client.request(event, ...args), `${event} did not answer`, 8000));
const add = async (values: Fields) =>
    number((await request("add", monitorPayload({ type: "group", active: false, ...values }))).monitorID);
const get = async (id: number) => record((await request("getMonitor", id)).monitor);
const parentOf = (id: number) => server.row("SELECT parent FROM monitor WHERE id = ?", id)?.parent;

afterEach(() => server?.dispose());

test("a parent that would create a loop is refused, whatever the type of its ID", async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    const root = await add({ name: "Root" });
    const middle = await add({ name: "Middle", parent: root });
    const leaf = await add({ name: "Leaf", parent: middle });
    const stored = server.query("SELECT * FROM monitor");
    const refused = { ok: false, msg: "Invalid Monitor Group" };
    for (const id of [root, middle, leaf]) {
        for (const parent of [id, String(id), ` ${id} `, `${id}.0`, `${id}e0`]) {
            const edited = { ...(await get(root)), parent };
            expect({ parent, reply: await request("editMonitor", edited) }).toEqual({ parent, reply: refused });
        }
    }
    const next = leaf + 1;
    for (const parent of [next, String(next)]) {
        const values = monitorPayload({ type: "group", parent });
        expect({ parent, reply: await request("add", values) }).toEqual({ parent, reply: refused });
    }
    expect(server.query("SELECT * FROM monitor")).toEqual(stored);

    // An ID that the client sends with a new monitor must not turn into a loop either.
    await request("add", monitorPayload({ type: "group", active: false, id: root, parent: leaf }));
    expect(parentOf(root)).toBeNull();

    const [first, second] = [await add({ name: "First" }), await add({ name: "Second" })];
    const edits = [
        { ...(await get(first)), parent: second },
        { ...(await get(second)), parent: first },
    ];
    // Clearing the statistics waits for the slow request and holds back later events, so both edits start at once.
    server.outbound.respond = async () => {
        await Bun.sleep(300);
        return new Response();
    };
    const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/", webhookContentType: "json" };
    const slow = request("testNotification", hook);
    const cleared = request("clearStatistics");
    const replies = await Promise.all(edits.map((edit) => request("editMonitor", edit)));
    await Promise.all([slow, cleared]);
    expect(replies.filter(({ ok }) => ok)).toHaveLength(1);
    expect([parentOf(first), parentOf(second)].filter((parent) => parent === null)).toHaveLength(1);

    expect(await request("editMonitor", { ...(await get(leaf)), parent: String(root) })).toMatchObject({ ok: true });
    expect(await get(leaf)).toMatchObject({ parent: root, path: expect.arrayContaining(["Root"]) });
});

test("a stored loop does not block the server, and its monitors can be edited and deleted", async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/", webhookContentType: "json" };
    const notification = number((await request("addNotification", hook, null)).id);
    const own = await add({ name: "Own", active: true });
    const [a, b] = [await add({ name: "A", active: true }), await add({ name: "B", active: true })];
    const [c, d, e] = [await add({ name: "C" }), await add({ name: "D" }), await add({ name: "E" })];
    const below = await add({ name: "Below", type: "manual", manual_status: 1, active: true, parent: a });
    const push = await add({
        name: "Push",
        type: "push",
        pushToken: "loop",
        interval: 3600,
        active: true,
        parent: own,
        notificationIDList: { [notification]: true },
    });
    await request("addMaintenance", manualMaintenance, { monitors: [{ id: a }] });

    const loop = [
        [own, own],
        [a, b],
        [b, a],
        [c, d],
        [d, e],
        [e, c],
    ];
    let lastBeat = 0;
    const restart = server.restart(() => {
        lastBeat = number(server.row("SELECT max(id) AS id FROM heartbeat")?.id);
        const database = new Database(server.databasePath, { strict: true });
        for (const [id, parent] of loop) {
            database.run("UPDATE monitor SET parent = ? WHERE id = ?", [parent, id]);
        }
        database.close();
    });
    await within(restart, "the server did not restart", 25_000);
    client = await server.connect();
    await within(client.login(), "the login did not answer", 8000);

    // The monitors of a loop count as having no parent. Everything below them stays where it is.
    const [list] = await client.next(0, "monitorList");
    const shown = Object.values(record(list)).map((value) => {
        const { id, parent, pathName, childrenIDs, maintenance } = record(value);
        return { id, parent, pathName, childrenIDs, maintenance };
    });
    const alone = { parent: null, childrenIDs: [], maintenance: false };
    expect(shown).toEqual([
        { ...alone, id: own, pathName: "Own", childrenIDs: [push] },
        { ...alone, id: a, pathName: "A", childrenIDs: [below], maintenance: true },
        { ...alone, id: b, pathName: "B" },
        { ...alone, id: c, pathName: "C" },
        { ...alone, id: d, pathName: "D" },
        { ...alone, id: e, pathName: "E" },
        { ...alone, id: below, parent: a, pathName: "A / Below", maintenance: true },
        { ...alone, id: push, parent: own, pathName: "Own / Push" },
    ]);

    // From the database: the event of the first check can come before a slow login ends.
    const beat = (id: number) =>
        until(
            () => server.row("SELECT status, msg FROM heartbeat WHERE monitor_id = ? AND id > ?", id, lastBeat),
            `monitor ${id} was not checked`
        );
    expect(await beat(b)).toMatchObject({ msg: "Group empty" });
    expect(await beat(below)).toMatchObject({ status: 3 });

    for (const status of ["up", "down"]) {
        const url = `${server.url}/api/push/loop?status=${status}`;
        expect((await fetch(url, { signal: AbortSignal.timeout(8000) })).status).toBe(200);
    }
    await until(() => server.outbound.requests.some(({ url }) => url.includes("hook.test")), "no notification");

    // The form sends what the server shows, so saving it removes the monitor from the loop.
    expect(await request("editMonitor", { ...(await get(b)), parent: a })).toMatchObject({ ok: false });
    expect(await request("editMonitor", await get(b))).toMatchObject({ ok: true });
    expect([parentOf(b), parentOf(a)]).toEqual([null, b]);
    expect(await get(below)).toMatchObject({ path: expect.arrayContaining(["B", "A"]) });
    expect(await request("editMonitor", await get(own))).toMatchObject({ ok: true });
    expect(parentOf(own)).toBeNull();

    // Deleting a group with its children leaves the other monitors of the loop.
    expect(await request("deleteMonitor", c, true)).toMatchObject({ ok: true });
    expect([parentOf(c), parentOf(d), parentOf(e)]).toEqual([undefined, e, null]);
    expect(await request("pauseMonitor", b)).toMatchObject({ ok: true });
    expect(await request("deleteMonitor", b, true)).toMatchObject({ ok: true });
    expect(string(server.row("SELECT group_concat(name) AS names FROM monitor")?.names)).toBe("Own,D,E,Push");
});
