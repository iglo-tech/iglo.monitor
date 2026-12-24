import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const DOWN = 0;
const UP = 1;
const ok = { ok: true };
const inactive: [number, unknown] = [404, { ok: false, msg: "Monitor not found or not active." }];

let server: ContractServer;
let client: Client;
let second: Client;
let stranger: Client;
let notification: number;
/** Every request that the server made, by path. The alerts go to /hook. */
let requests: Array<string>;
/** Requests to these paths wait until the test lets them go. */
let held: Map<string, ReturnType<typeof Promise.withResolvers<void>>>;
let statuses: Record<string, number>;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    second = await server.connect();
    await second.login();
    stranger = await server.connectOtherAccount();
    const hook = { name: "hook", type: "webhook", webhookContentType: "json", webhookURL: "http://hook.test/hook" };
    notification = number(record(await client.request("addNotification", hook, null)).id);
});

beforeEach(() => {
    requests = [];
    held = new Map();
    statuses = {};
    server.outbound.respond = async ({ url }) => {
        const { pathname } = new URL(url);
        requests.push(pathname);
        await held.get(pathname)?.promise;
        return new Response("body", { status: statuses[pathname] ?? 200 });
    };
});

afterEach(async () => {
    for (const { resolve } of held.values()) {
        resolve();
    }
    for (const { id } of server.query("SELECT id FROM monitor")) {
        await client.request("deleteMonitor", id, false);
    }
    expect([client, second].flatMap((each) => each.repeatedReplies())).toEqual([]);
});

afterAll(() => server?.dispose());

/** Keeps the requests to a path waiting. */
function hold(path: string) {
    const gate = Promise.withResolvers<void>();
    held.set(path, gate);
    return () => {
        held.delete(path);
        gate.resolve();
    };
}

const isRequested = (path: string, times = 1) =>
    until(() => requests.filter((request) => request === path).length >= times, `${times} requests to ${path}`);

const payload = (path: string, values: Fields = {}) =>
    monitorPayload({
        url: `http://target.test${path}`,
        interval: 3600,
        timeout: 40,
        notificationIDList: { [notification]: true },
        ...values,
    });

async function add(path: string, values: Fields = {}) {
    const reply = record(await client.request("add", payload(path, values)));
    expect(reply).toMatchObject(ok);
    return number(reply.monitorID);
}

async function push(token: string, query = ""): Promise<[number, unknown]> {
    const response = await fetch(`${server.url}/api/push/${token}${query}`);
    return [response.status, await response.json()];
}

const stored = (id: number) =>
    server.query("SELECT status FROM heartbeat WHERE monitor_id = ? ORDER BY id", id).map(({ status }) => status);

const isBeat =
    (id: number) =>
    ([beat]: Array<unknown>) =>
        record(beat).monitorID === id;

/** The names of the events about a monitor, and of the maintenance list, which has no ID. */
const eventsAbout = (from: Client, mark: number, id: number) =>
    from
        .since(mark)
        .filter(({ event, args: [value] }) => event === "maintenanceList" || value === id || isAbout(value, id))
        .map(({ event, args }) => (event === "uptime" ? `uptime ${String(args[1])}` : event));

const isAbout = (value: unknown, id: number) =>
    typeof value === "object" && value !== null && "monitorID" in value && value.monitorID === id;

/** Whether a request has its reply. Everything that the server did before is certain to have arrived. */
async function isAnswered(from: Client, replies: ReadonlyArray<unknown>) {
    await from.settle();
    return replies.length > 0;
}

test("a check sends its events in a fixed order, to every session of the account and to no other", async () => {
    const marks = [client, second, stranger].map((each) => each.mark());
    const id = await add("/order");
    const order = ["heartbeat", "avgPing", "uptime 24", "uptime 720", "uptime 1y"];
    for (const [index, each] of [client, second].entries()) {
        await each.next(marks[index], "uptime", ([about, period]) => about === id && period === "1y");
        const events = eventsAbout(each, marks[index], id);
        // The first result is a change, which sends the maintenance list before it.
        expect(events.slice(events.lastIndexOf("maintenanceList"))).toEqual(["maintenanceList", ...order]);
    }
    await stranger.settle();
    expect(stranger.since(marks[2])).toEqual([]);

    const mark = client.mark();
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    await client.next(mark, "uptime", ([about, period]) => about === id && period === "1y");
    expect(eventsAbout(client, mark, id)).toEqual(order);
});

test("each push waits for the alert of the one before it, and its events come after the alert", async () => {
    const id = await add("", { type: "push", pushToken: "order" });
    expect(await push("order")).toEqual([200, ok]);
    const release = hold("/hook");
    const mark = client.mark();
    const down = push("order", "?status=down");
    await isRequested("/hook");
    const up = push("order");
    await client.settle();
    // The result is stored before its alert goes out, but clients hear of it only after the alert.
    expect(stored(id)).toEqual([UP, DOWN]);
    expect(client.since(mark, "heartbeat")).toEqual([]);
    expect(requests).toEqual(["/hook"]);
    release();
    expect(await Promise.all([down, up])).toEqual([
        [200, ok],
        [200, ok],
    ]);
    await client.settle();
    expect(client.since(mark, "heartbeat").map(({ args: [beat] }) => record(beat).status)).toEqual([DOWN, UP]);
    expect(requests).toEqual(["/hook", "/hook"]);
    expect(stored(id)).toEqual([UP, DOWN, UP]);
});

test("a pause does not wait for a push that is alerting, and refuses the push behind it", async () => {
    const id = await add("", { type: "push", pushToken: "paused" });
    expect(await push("paused")).toEqual([200, ok]);
    const release = hold("/hook");
    const mark = client.mark();
    const alerting = push("paused", "?status=down");
    await isRequested("/hook");
    const queued = push("paused");
    await client.settle();
    expect(await client.request("pauseMonitor", id)).toMatchObject(ok);
    expect(await push("paused")).toEqual(inactive);
    release();
    expect(await Promise.all([alerting, queued])).toEqual([[200, ok], inactive]);
    await client.next(mark, "heartbeat", isBeat(id));
    expect(stored(id)).toEqual([UP, DOWN]);
});

test("a push that waits during an edit is judged by the new settings", async () => {
    const values = { type: "push", pushToken: "edited" };
    const id = await add("", values);
    expect(await push("edited")).toEqual([200, ok]);
    const release = hold("/hook");
    const alerting = push("edited", "?status=down");
    await isRequested("/hook");
    const queued = push("edited", "?status=down");
    await client.settle();
    expect(await client.request("editMonitor", payload("", { ...values, id, upsideDown: true }))).toMatchObject(ok);
    release();
    expect(await Promise.all([alerting, queued])).toEqual([
        [200, ok],
        [200, ok],
    ]);
    expect(stored(id)).toEqual([UP, DOWN, UP]);
});

test("an edit waits for a running check, drops its result and checks the new address", async () => {
    statuses["/old"] = 500;
    const release = hold("/old");
    const mark = client.mark();
    const id = await add("/old");
    await isRequested("/old");
    const replies = client.track("editMonitor", payload("/new", { id }));
    expect(await isAnswered(client, replies)).toBe(false);
    release();
    await until(() => replies.length > 0, "a reply to the edit");
    const [beat] = await client.next(mark, "heartbeat", isBeat(id));
    expect(beat).toMatchObject({ status: UP });
    await client.settle();
    expect(stored(id)).toEqual([UP]);
    expect(requests).toEqual(["/old", "/new"]);
});

test.each(["pauseMonitor", "deleteMonitor", "editMonitor"])(
    "%s waits for the alert of a running check, whose events come before the reply",
    async (event) => {
        statuses["/failing"] = 500;
        const release = hold("/hook");
        const mark = client.mark();
        const id = await add("/failing");
        await isRequested("/hook");
        const args = { pauseMonitor: [id], deleteMonitor: [id, false], editMonitor: [payload("/failing", { id })] };
        const replies = client.track(event, ...args[event as keyof typeof args]);
        expect(await isAnswered(client, replies)).toBe(false);
        expect(stored(id)).toEqual([DOWN]);
        expect(client.since(mark, "heartbeat")).toEqual([]);
        release();
        await until(() => replies.length > 0, `a reply to ${event}`);
        const [{ envelope, position }] = replies;
        expect(envelope).toMatchObject({ args: [ok] });
        const before = client.events.slice(mark, position).filter(({ args: [value] }) => isAbout(value, id));
        expect(before.map(({ event: name }) => name)).toEqual(["heartbeat"]);
        expect(requests.filter((path) => path === "/hook")).toHaveLength(1);
    }
);

test("changes from two sessions during an alert happen in the order in which they were sent", async () => {
    statuses["/failing"] = 500;
    const id = await add("/failing", { notificationIDList: {} });
    await until(() => stored(id).length === 1, "the first result");
    statuses["/failing"] = 200;
    expect(
        await client.request("editMonitor", payload("/failing", { id, notificationIDList: { [notification]: true } }))
    ).toMatchObject(ok);
    await isRequested("/hook");
    await until(() => stored(id).length === 2, "the second result");

    statuses["/failing"] = 500;
    const release = hold("/hook");
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    await isRequested("/hook", 2);
    const paused = client.track("pauseMonitor", id);
    await client.settle();
    const resumed = second.track("resumeMonitor", id);
    await second.settle();
    const pausedAgain = client.track("pauseMonitor", id);
    await client.settle();
    expect([paused.length, resumed.length, pausedAgain.length]).toEqual([0, 0, 0]);
    release();
    await until(() => paused.length > 0 && resumed.length > 0 && pausedAgain.length > 0, "every reply");
    expect(paused[0].position).toBeLessThan(pausedAgain[0].position);
    await client.settle();
    expect(server.row("SELECT active FROM monitor WHERE id = ?", id)).toEqual({ active: 0 });
    const checks = requests.length;
    await Bun.sleep(300);
    expect(requests).toHaveLength(checks);
});

test("the certificate and the domain are announced to every session of the account and to no other", async () => {
    const respond = server.outbound.respond;
    server.outbound.respond = (request) => {
        if (request.url === "https://data.iana.org/rdap/dns.json") {
            return Response.json({ services: [[["com"], ["https://rdap.test/"]]] });
        }
        return request.url.startsWith("https://rdap.test/")
            ? Response.json({ events: [{ eventAction: "expiration", eventDate: "2099-01-01T00:00:00Z" }] })
            : respond(request);
    };
    const secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response("ok") });
    const marks = [client, second, stranger].map((each) => each.mark());
    const url = `https://localhost:${secure.port}/`;
    const certified = await add("", { url, ignoreTls: true, expiryNotification: true });
    const registered = await add("", { url: "http://www.example.com/", domainExpiryNotification: true });
    for (const [index, each] of [client, second].entries()) {
        await each.next(marks[index], "certInfo", ([about]) => about === certified);
        await each.next(marks[index], "domainInfo", ([about]) => about === registered);
    }
    await stranger.settle();
    expect(stranger.since(marks[2])).toEqual([]);
    await secure.stop(true);
});

// Last, because it closes the connections.
test("a shutdown drops the result of a running check, and waits for an alert that is going out", async () => {
    // The server stops the monitors by ID, so it reaches the check first, before that has its answer.
    statuses["/running"] = 500;
    const releaseCheck = hold("/running");
    const running = await add("/running");
    await isRequested("/running");
    statuses["/failing"] = 500;
    const releaseAlert = hold("/hook");
    const alerting = await add("/failing");
    await isRequested("/hook");

    for (const each of [client, second, stranger]) {
        each.close();
    }
    let isStopped = false;
    const restarted = server.restart(() => {
        isStopped = true;
        expect(stored(alerting)).toEqual([DOWN]);
        expect(stored(running)).toEqual([]);
        expect(requests.filter((path) => path === "/hook")).toHaveLength(1);
        statuses = {};
    });
    await until(() => server.output().includes("Stopping all monitors"), "the shutdown");
    await Bun.sleep(100);
    releaseCheck();
    // Without the alert, the server would be gone after about two seconds.
    await Bun.sleep(3000);
    expect(isStopped).toBe(false);
    releaseAlert();
    await restarted;
    expect(isStopped).toBe(true);
    client = await server.connect();
    await client.login();
    second = client;
    stranger = client;
});
