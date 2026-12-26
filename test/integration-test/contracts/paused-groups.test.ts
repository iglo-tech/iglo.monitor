import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, openDatabase, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const DOWN = 0;
const UP = 1;
/** The product allows no interval below 20 seconds, so the tests store this one, the shortest that a check uses. */
const interval = 1;
/** Longer than that interval, so that a monitor that still runs starts a check in it. */
const quietTime = 1500;

let server: ContractServer;
let client: Client;
let notification: number;
let status = 200;
let requests: Array<{ path: string; at: number }> = [];
let alerts: Array<string> = [];

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    const hook = { type: "webhook", httpMethod: "post", webhookContentType: "json", webhookURL: "http://hook.test/" };
    notification = number(record(await client.request("addNotification", { name: "hook", ...hook }, null)).id);
});

beforeEach(() => {
    status = 200;
    requests = [];
    alerts = [];
    server.outbound.respond = ({ url, body }) => {
        const { host, pathname } = new URL(url);
        if (host === "hook.test") {
            alerts.push(String(record(JSON.parse(body)).msg));
            return new Response("ok");
        }
        requests.push({ path: pathname, at: Date.now() });
        return new Response("body", { status });
    };
});

afterEach(async () => {
    for (const { id } of server.query("SELECT id FROM monitor ORDER BY id DESC")) {
        await client.request("deleteMonitor", number(id), false);
    }
});

afterAll(() => server?.dispose());

const ok = { ok: true };
const target = (path: string) => `http://target.test${path}`;
const isRequested = (path: string) =>
    until(() => requests.some((request) => request.path === path), `${path} is requested`);

async function add(values: Fields) {
    const reply = record(await client.request("add", monitorPayload(values)));
    expect(reply).toMatchObject(ok);
    return number(reply.monitorID);
}

function store(sql: string, ...params: Array<number>) {
    const database = openDatabase(server.databasePath);
    database.run(sql, params);
    database.close();
}

const addGroup = (name: string, parent: number | null = null) => add({ type: "group", name, parent });

const checked = (path: string, parent: number | null) => ({
    name: path,
    url: target(path),
    parent,
    notificationIDList: { [notification]: true },
});

/** Adds a monitor that requests `path` at every short interval. */
async function addChecked(path: string, parent: number | null) {
    const id = await add({ ...checked(path, parent), active: false });
    store(`UPDATE monitor SET interval = ${interval} WHERE id = ?`, id);
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    return id;
}

/** What each update of the list has sent, by monitor. */
const updates = (events: Client["events"]) =>
    events.filter(({ event }) => event === "updateMonitorIntoList").map(({ args: [list] }) => record(list));

const merged = (events: Client["events"]) =>
    Object.fromEntries(updates(events).flatMap((list) => Object.entries(list)));

/** Edits a monitor and returns the updates of the list that arrive before the reply. */
async function edit(values: Fields) {
    const { reply, before } = await client.exchange("editMonitor", monitorPayload(values));
    expect(reply).toMatchObject(ok);
    return updates(before);
}

/** Lets a check that is running end, and then expects no request, heartbeat or alert. */
async function expectQuiet(...ids: Array<number>) {
    await Bun.sleep(300);
    requests = [];
    alerts = [];
    const mark = await client.settle();
    await Bun.sleep(quietTime);
    await client.settle();
    const heartbeats = client.since(mark, "heartbeat").map(({ args: [beat] }) => number(record(beat).monitorID));
    expect({ requests, alerts, heartbeats: heartbeats.filter((id) => ids.includes(id)) }).toEqual({
        requests: [],
        alerts: [],
        heartbeats: [],
    });
}

test("a paused group stops the checks and alerts of everything below it, and resuming starts them", async () => {
    const top = await addGroup("Top");
    const inner = await addGroup("Inner", top);
    const child = await addChecked("/child", inner);
    const paused = await addChecked("/paused", inner);
    await isRequested("/child");
    expect(await client.request("pauseMonitor", paused)).toMatchObject(ok);

    const pausing = await client.exchange("pauseMonitor", top);
    expect(pausing.reply).toMatchObject(ok);
    const asleep = { active: false, forceInactive: true };
    expect(merged(pausing.before)).toMatchObject({
        [top]: { active: false, forceInactive: false },
        [inner]: asleep,
        [child]: asleep,
        [paused]: asleep,
    });
    status = 500;
    await expectQuiet(inner, child, paused);

    // It counts as resumed on its own, but the group still keeps it from running.
    expect(await client.request("resumeMonitor", child)).toMatchObject(ok);
    await expectQuiet(child);

    const mark = client.mark();
    const resuming = await client.exchange("resumeMonitor", top);
    const awake = { active: true, forceInactive: false };
    expect(merged(resuming.before)).toMatchObject({
        [top]: awake,
        [inner]: awake,
        [child]: awake,
        [paused]: { active: false, forceInactive: false },
    });
    const [beat] = await client.next(mark, "heartbeat", ([value]) => record(value).monitorID === child);
    expect(beat).toMatchObject({ status: DOWN, important: true });
    await until(() => alerts.length > 0, "an alert");
    expect(alerts).toEqual([expect.stringContaining("[/child] [🔴 Down]")]);
    expect(requests.filter(({ path }) => path === "/paused")).toEqual([]);
});

test("a server start leaves the monitors below a paused group asleep, also when one is edited there", async () => {
    const top = await addGroup("Top");
    const inner = await addGroup("Inner", top);
    const child = await addChecked("/child", inner);
    const other = await addChecked("/other", inner);
    expect(await client.request("pauseMonitor", top)).toMatchObject(ok);
    client.close();
    await server.restart();
    client = await server.connect();
    await client.login();
    // The start spreads the first checks over up to a second for each monitor.
    await Bun.sleep(2000);
    await expectQuiet(child, other);
    await edit({ ...checked("/edited", inner), id: child });
    await expectQuiet(child, other);
    expect(await client.request("resumeMonitor", top)).toMatchObject(ok);
    await isRequested("/edited");
    await isRequested("/other");
    expect(requests.filter(({ path }) => path === "/child")).toEqual([]);
});

test("a monitor added to a paused group or edited in it waits, and moving it decides whether it runs", async () => {
    const paused = await addGroup("Paused");
    const running = await addGroup("Running");
    expect(await client.request("pauseMonitor", paused)).toMatchObject(ok);
    const id = await add(checked("/old", paused));
    await expectQuiet(id);

    await edit({ ...checked("/new", paused), id });
    await expectQuiet(id);
    await edit({ ...checked("/new", running), id });
    await isRequested("/new");
    expect(requests.map(({ path }) => path)).toEqual(["/new"]);

    // An edit starts a running monitor again. Below a paused group nothing of the old settings may go on.
    store(`UPDATE monitor SET interval = ${interval} WHERE id = ?`, id);
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    await edit({ ...checked("/moved", paused), id });
    await expectQuiet(id);
});

test.each(["moved out", "deleted", "changed into another type"])(
    "the monitors below a paused group run again after it was %s",
    async (change) => {
        const top = await addGroup("Top");
        const inner = await addGroup("Inner", top);
        // With its normal interval it does not look again by itself during the test.
        const child = await add(checked("/child", inner));
        await isRequested("/child");
        const paused = change === "moved out" ? top : inner;
        const pausing = await client.exchange("pauseMonitor", paused);
        expect(merged(pausing.before)).toMatchObject({ [child]: { active: false, forceInactive: true } });
        await expectQuiet(child);
        const { reply, before } =
            change === "deleted"
                ? await client.exchange("deleteMonitor", inner, false)
                : await client.exchange(
                      "editMonitor",
                      change === "moved out"
                          ? monitorPayload({ id: inner, type: "group", name: "Inner", parent: null })
                          : monitorPayload({ id: inner, type: "manual", name: "Inner", parent: top })
                  );
        expect(reply).toMatchObject(ok);
        expect(merged(before)).toMatchObject({ [child]: { active: true, forceInactive: false } });
        await isRequested("/child");
    }
);

/** Adds a monitor below a new group, whose request gets no answer until the returned function is called. */
async function addSlow() {
    const group = await addGroup("Group");
    const child = await add({ ...checked("/slow", group), active: false, timeout: 40 });
    const { promise: answer, resolve } = Promise.withResolvers<void>();
    const respond = server.outbound.respond;
    server.outbound.respond = async (request) => {
        const response = await respond(request);
        if (request.url === target("/slow")) {
            await answer;
        }
        return response;
    };
    expect(await client.request("resumeMonitor", child)).toMatchObject(ok);
    await isRequested("/slow");
    return { group, child, answer: resolve };
}

const slowRequests = () => requests.filter(({ path }) => path === "/slow").length;

// Bug #503: a pause used to wait for the check that was running. It ends it now, so a resume starts a new one at once.
test("resuming a group whose check was running starts a new one, and only the last one stores a beat", async () => {
    const { group, child, answer } = await addSlow();
    for (const [index, event] of ["pauseMonitor", "resumeMonitor", "pauseMonitor", "resumeMonitor"].entries()) {
        expect(await client.request(event, group)).toMatchObject(ok);
        if (event === "resumeMonitor") {
            await until(() => slowRequests() === (index + 1) / 2 + 1, "the new check");
        }
    }
    answer();
    await Bun.sleep(quietTime);
    expect(slowRequests()).toBe(3);
    expect(server.query("SELECT status FROM heartbeat WHERE monitor_id = ?", child)).toEqual([{ status: UP }]);
});

test.each(["deleted", "stopped with the server"])(
    "a monitor that was resumed during a check does not start again when it is %s",
    async (end) => {
        const { group, child, answer } = await addSlow();
        expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
        expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
        await until(() => slowRequests() === 2, "the new check");
        if (end === "deleted") {
            expect(await client.request("deleteMonitor", child, false)).toMatchObject(ok);
            answer();
            await Bun.sleep(quietTime);
            expect(slowRequests()).toBe(2);
        } else {
            client.close();
            let atExit = 0;
            await server.restart(() => {
                atExit = slowRequests();
            });
            answer();
            client = await server.connect();
            await client.login();
            expect(atExit).toBe(2);
        }
    }
);

test("a group moved into a paused group takes its monitors along", async () => {
    const paused = await addGroup("Paused");
    expect(await client.request("pauseMonitor", paused)).toMatchObject(ok);
    const group = await addGroup("Moved");
    const child = await addChecked("/child", group);
    await isRequested("/child");
    await edit({ id: group, type: "group", name: "Moved", parent: paused });
    await expectQuiet(child);
});

test("the result of a check that was running when the group was paused is dropped", async () => {
    const group = await addGroup("Group");
    const child = await add({ ...checked("/slow", group), active: false, timeout: 30 });
    const { promise: answer, resolve } = Promise.withResolvers<Response>();
    const respond = server.outbound.respond;
    server.outbound.respond = (request) => {
        const response = respond(request);
        return request.url === target("/slow") ? answer : response;
    };
    expect(await client.request("resumeMonitor", child)).toMatchObject(ok);
    await isRequested("/slow");
    // The pause does not wait for the slow answer.
    expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
    resolve(new Response("late", { status: 500 }));
    await Bun.sleep(quietTime);
    expect(alerts).toEqual([]);
    expect(server.query("SELECT status FROM heartbeat WHERE monitor_id = ?", child)).toEqual([]);
});

test("a push below a paused group is refused, and gets a full interval after the group resumes", async () => {
    const group = await addGroup("Group");
    const pushed = { type: "push", pushToken: "below-a-group", parent: group };
    const id = await add({ ...pushed, active: false, notificationIDList: { [notification]: true } });
    store("UPDATE monitor SET interval = 3 WHERE id = ?", id);
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    const push = async () => {
        const response = await fetch(`${server.url}/api/push/below-a-group?status=up`);
        const answer: unknown = await response.json();
        return [response.status, answer];
    };
    expect(await push()).toEqual([200, { ok: true }]);
    expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
    expect(await push()).toEqual([404, { ok: false, msg: "Monitor not found or not active." }]);
    // Resumed after most of the interval: the timer from before the pause would end now and report it as down.
    await Bun.sleep(2500);
    expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
    await Bun.sleep(2000);
    expect(server.query("SELECT status FROM heartbeat WHERE monitor_id = ?", id)).toEqual([{ status: UP }]);
    expect(await push()).toEqual([200, { ok: true }]);
});

test("a push monitor started below a paused group gets a full interval when the group resumes", async () => {
    const group = await addGroup("Group");
    expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
    const id = await add({ type: "push", pushToken: "started-asleep", parent: group, active: false });
    store("UPDATE monitor SET interval = 3 WHERE id = ?", id);
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    // The first interval of the monitor would end soon after the group resumes.
    await Bun.sleep(2000);
    expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
    await Bun.sleep(2000);
    expect(server.query("SELECT status FROM heartbeat WHERE monitor_id = ?", id)).toEqual([]);
    await until(() => server.query("SELECT id FROM heartbeat WHERE monitor_id = ?", id).length > 0, "a missed push");
});

test("a server start does not start a monitor that a client changes meanwhile", async () => {
    // The start waits 300 to 1000 ms after each of these, so it reaches the others after the changes.
    for (const path of ["/1", "/2", "/3", "/4", "/5"]) {
        await add({ ...checked(path, null), interval: 3600 });
    }
    const group = await addGroup("Group");
    const child = await addChecked("/child-old", group);
    const edited = await addChecked("/old", null);
    const paused = await addChecked("/paused", null);
    const deleted = await addChecked("/deleted", null);
    expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
    // Takes no time, unlike the check of a password, during which the start would go on.
    const token = await client.login();
    client.close();
    await server.restart(() => {
        requests = [];
    });
    client = await server.connect();
    expect(await client.request("loginByToken", token)).toMatchObject(ok);
    await edit({ ...checked("/child-new", group), id: child });
    expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
    await edit({ ...checked("/new", null), id: edited });
    expect(await client.request("pauseMonitor", paused)).toMatchObject(ok);
    expect(await client.request("deleteMonitor", deleted, false)).toMatchObject(ok);
    await isRequested("/5");
    await Bun.sleep(5000);
    const changed = requests.map(({ path }) => path).filter((path) => !/^\/\d$/u.test(path));
    expect(changed.sort()).toEqual(["/child-new", "/new"]);
});

test("no check starts while a shutdown waits for another monitor", async () => {
    const group = await addGroup("Group");
    expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
    const alert = Promise.withResolvers<Response>();
    const { respond } = server.outbound;
    server.outbound.respond = (request) => {
        const { host, pathname } = new URL(request.url);
        const reply = respond(request);
        if (host === "hook.test") {
            return alert.promise;
        }
        return pathname === "/slow-alert" ? new Response("", { status: 500 }) : reply;
    };
    // The shutdown stops the monitors by ID, so it waits for the alert of the first one before it reaches the other.
    await addChecked("/slow-alert", group);
    await addChecked("/other", group);
    expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
    await until(() => alerts.length > 0, "an alert");
    await isRequested("/other");

    client.close();
    const stopping = () => server.output().split("Stopping all monitors").length;
    const before = stopping();
    const restarted = server.restart();
    await until(() => stopping() > before, "the shutdown");
    // A check that already ran may still send its request.
    await Bun.sleep(200);
    requests = [];
    await Bun.sleep(quietTime);
    const started = [...requests];
    alert.resolve(new Response("ok"));
    await restarted;
    client = await server.connect();
    await client.login();
    expect(started).toEqual([]);
});

test("the status and uptime of a group leave out a paused group in it", async () => {
    const inner = await addGroup("Inner");
    status = 500;
    await addChecked("/bad", inner);
    await until(() => alerts.length > 0, "an alert");
    expect(await client.request("pauseMonitor", inner)).toMatchObject(ok);
    let mark = client.mark();
    const good = await add({ type: "manual", name: "Good", manual_status: UP, interval: 3600 });
    await client.next(mark, "heartbeat", ([value]) => record(value).monitorID === good);

    const top = await add({ type: "group", name: "Top", active: false });
    store("UPDATE monitor SET parent = ? WHERE id IN (?, ?)", top, inner, good);
    mark = client.mark();
    expect(await client.request("resumeMonitor", top)).toMatchObject(ok);
    const [beat] = await client.next(mark, "heartbeat", ([value]) => record(value).monitorID === top);
    expect(beat).toMatchObject({ status: UP, msg: "All children up and running" });
    const [, , uptime] = await client.next(mark, "uptime", ([id, period]) => id === top && period === 24);
    expect(uptime).toBe(1);
});

test("resuming a group spreads the first checks of its monitors", async () => {
    const group = await addGroup("Group");
    expect(await client.request("pauseMonitor", group)).toMatchObject(ok);
    const paths = ["/a", "/b", "/c"];
    const ids = [];
    for (const path of paths) {
        ids.push(await add(checked(path, group)));
    }
    await expectQuiet(...ids);
    expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
    await until(() => requests.length === paths.length, "every first check");
    const [first, second, third] = requests.map(({ at }) => at);
    // The server waits 300 to 1000 ms between two. A busy host can bring the ends of two waits closer together.
    expect(third - first).toBeGreaterThan(400);
    expect(second - first).toBeGreaterThan(100);
});

test("a renamed or moved group sends the new paths of everything below it", async () => {
    const outer = await addGroup("G");
    const inner = await addGroup("H", outer);
    const leaf = await add({ type: "manual", name: "leaf", active: false, parent: inner });
    const [, renamed] = await edit({ id: outer, type: "group", name: "G2" });
    expect(renamed).toMatchObject({
        [inner]: { path: ["G2", "H"], pathName: "G2 / H" },
        [leaf]: { path: ["G2", "H", "leaf"], pathName: "G2 / H / leaf" },
    });
    const [, moved] = await edit({ id: inner, type: "group", name: "H", parent: null });
    expect(moved).toMatchObject({ [leaf]: { path: ["H", "leaf"], pathName: "H / leaf" } });
    expect(await edit({ id: leaf, type: "manual", name: "leaf 2", parent: inner })).toEqual([
        { [leaf]: expect.objectContaining({ pathName: "H / leaf 2" }) },
    ]);
});
