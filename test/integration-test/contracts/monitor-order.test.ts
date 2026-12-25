import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const DOWN = 0;
const UP = 1;
const PENDING = 2;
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

/** Runs SQL while the server runs. */
function write(sql: string) {
    const database = new Database(server.databasePath, { strict: true });
    database.run("PRAGMA busy_timeout = 5000");
    database.run(sql);
    database.close();
}

/** Keeps the requests to a path waiting. */
function hold(path: string) {
    const gate = Promise.withResolvers<void>();
    held.set(path, gate);
    return () => {
        held.delete(path);
        gate.resolve();
    };
}

/** Restarts the server. Afterwards the only session is a new one of the account. */
async function restart(between?: () => void) {
    for (const each of [client, second, stranger]) {
        each.close();
    }
    await server.restart(between);
    client = await server.connect();
    await client.login();
    second = client;
    stranger = client;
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
    // Every field. The first result after a start has no duration.
    expect(client.since(mark, "heartbeat").map(({ args }) => args)).toEqual([
        [
            {
                monitorID: id,
                status: UP,
                time: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/),
                msg: "200 - OK",
                ping: expect.any(Number),
                important: false,
                retries: 0,
            },
        ],
    ]);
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

// The bulk actions of the dashboard send the ID as text.
test.each(["pauseMonitor", "resumeMonitor", "deleteMonitor", "editMonitor"])(
    "%s with the ID as text waits for a running check as well",
    async (event) => {
        statuses["/failing"] = 500;
        const release = hold("/hook");
        const id = await add("/failing");
        await isRequested("/hook");
        const text = String(id);
        const args = {
            pauseMonitor: [text],
            resumeMonitor: [text],
            deleteMonitor: [text, false],
            editMonitor: [payload("/failing", { id: text })],
        };
        const replies = client.track(event, ...args[event as keyof typeof args]);
        expect(await isAnswered(client, replies)).toBe(false);
        // Another change of the same monitor waits behind it.
        const next = second.track("pauseMonitor", id);
        expect(await isAnswered(second, next)).toBe(false);
        release();
        await until(() => replies.length > 0 && next.length > 0, "both replies");
        expect(replies[0].envelope).toMatchObject({ args: [ok] });
        const active = event === "deleteMonitor" ? [] : [{ active: 0 }];
        expect(server.query("SELECT active FROM monitor WHERE id = ?", id)).toEqual(active);
    }
);

// JavaScript rounds the first ID of each pair to the second, which is the ID of another monitor.
const tooHigh = ["9007199254740993", "9007199254740992"] as const;
const tooLow = ["-9007199254740993", "-9007199254740992"] as const;

/** Stores a group with the first unsafe ID, as an import could, and an unrelated monitor with the second. */
async function withUnsafeMonitors(
    unsafeIDs: typeof tooHigh | typeof tooLow,
    parent: number | null,
    work: () => Promise<void>
) {
    const [unsafeID, neighbourID] = unsafeIDs;
    const [{ seq }] = server.query("SELECT seq FROM sqlite_sequence WHERE name = 'monitor'");
    const columns = "id, name, type, active, user_id, parent";
    try {
        write(`INSERT INTO monitor (${columns}) VALUES (${unsafeID}, 'Imported', 'group', 0, 1, ${parent})`);
        write(`INSERT INTO monitor (${columns}) VALUES (${neighbourID}, 'Neighbour', 'manual', 1, 1, NULL)`);
        for (const id of unsafeIDs) {
            write(`INSERT INTO heartbeat (monitor_id, status, time, important) VALUES (${id}, 1, '2026-01-01', 0)`);
        }
        await work();
    } finally {
        write(`UPDATE monitor SET parent = NULL WHERE parent = ${unsafeID}`);
        write(`DELETE FROM heartbeat WHERE monitor_id IN (${unsafeIDs.join()})`);
        write(`DELETE FROM monitor WHERE id IN (${unsafeIDs.join()})`);
        write(`UPDATE sqlite_sequence SET seq = ${number(seq)} WHERE name = 'monitor'`);
    }
}

const monitorRows = () =>
    server.query(
        "SELECT CAST(id AS TEXT) AS id, name, active, CAST(parent AS TEXT) AS parent FROM monitor ORDER BY monitor.id"
    );

const rowsOfMonitors = () => [
    monitorRows(),
    server.query("SELECT CAST(monitor_id AS TEXT) AS id FROM heartbeat ORDER BY heartbeat.id"),
];

async function expectUnchanged(work: () => Promise<void>) {
    const before = rowsOfMonitors();
    const mark = client.mark();
    await work();
    await client.settle();
    expect(client.since(mark, "deleteMonitorFromList", "updateMonitorIntoList", "heartbeatList")).toEqual([]);
    expect(rowsOfMonitors()).toEqual(before);
}

test.each(["pauseMonitor", "resumeMonitor", "deleteMonitor", "editMonitor", "clearHeartbeats"])(
    "%s refuses an ID that is not a plain, safe integer and changes nothing",
    async (event) => {
        const id = await add("/ok");
        await until(() => stored(id).length > 0, "the first check");
        const text = String(id);
        const odd = [`0${text}`, `${text}abc`, `${text}.0`, ` ${text}`, `+${text}`, "", null, id + 0.5, 1.5];
        const refused = async () => {
            for (const sent of [
                ...tooHigh,
                ...tooLow,
                Number(tooHigh[1]),
                Number(tooLow[1]),
                ...odd,
                0,
                -id,
                true,
                [id],
            ]) {
                const change = event === "editMonitor" ? payload("/ok", { id: sent, name: "Changed" }) : sent;
                const rest = event === "deleteMonitor" ? [true] : [];
                const reply = await client.request(event, change, ...rest);
                expect([sent, reply]).toEqual([sent, { ok: false, msg: "Invalid monitor ID." }]);
            }
        };
        await withUnsafeMonitors(tooHigh, null, () => expectUnchanged(refused));
        await withUnsafeMonitors(tooLow, null, () => expectUnchanged(refused));
    }
);

test.each([
    { ids: tooHigh, depth: 0, hasChild: false },
    { ids: tooHigh, depth: 1, hasChild: false },
    { ids: tooHigh, depth: 2, hasChild: false },
    { ids: tooHigh, depth: 0, hasChild: true },
    { ids: tooHigh, depth: 1, hasChild: true },
    { ids: tooLow, depth: 0, hasChild: false },
    { ids: tooLow, depth: 1, hasChild: false },
])("a group is not deleted with a monitor whose ID is not safe: %p", async ({ ids, depth, hasChild }) => {
    const values = { type: "group", active: false };
    const group = await add("", { ...values, name: "Group" });
    // It has the lowest ID, so it would be the first to go.
    await add("", { type: "manual", active: false, parent: group });
    let parent = group;
    for (let level = 0; level < depth; level++) {
        parent = await add("", { ...values, name: `Level ${level}`, parent });
    }
    const child = await add("", { type: "manual", active: false });
    await withUnsafeMonitors(ids, parent, async () => {
        if (hasChild) {
            write(`UPDATE monitor SET parent = ${ids[0]} WHERE id = ${child}`);
        }
        await expectUnchanged(async () => {
            expect(await client.request("deleteMonitor", group, true)).toEqual({
                ok: false,
                msg: "A monitor in this group has an ID outside 1 to 9007199254740991 and cannot be deleted.",
            });
        });
    });
});

test.each([[tooHigh], [tooLow]])("a group is deleted without its monitors, also if one is %p", async (ids) => {
    const [unsafeID] = ids;
    const group = await add("", { type: "group", active: false, name: "Group" });
    const child = await add("", { type: "manual", active: false });
    await withUnsafeMonitors(ids, group, async () => {
        write(`UPDATE monitor SET parent = ${unsafeID} WHERE id = ${child}`);
        const kept = monitorRows()
            .filter(({ id }) => id !== String(group))
            .map((row) => (row.id === unsafeID ? { ...row, parent: null } : row));
        expect(await client.request("deleteMonitor", group, false)).toMatchObject(ok);
        expect(monitorRows()).toEqual(kept);
    });
});

test.each([
    { sent: ["pauseMonitor", "resumeMonitor"], active: 1, checks: 1 },
    { sent: ["pauseMonitor", "resumeMonitor", "pauseMonitor"], active: 0, checks: 0 },
])("changes from two sessions during an alert happen in the order in which they were sent: $sent", async (expected) => {
    statuses["/failing"] = 500;
    const release = hold("/hook");
    const id = await add("/failing");
    await isRequested("/hook");
    const replies: Array<ReturnType<Client["track"]>> = [];
    for (const [index, event] of expected.sent.entries()) {
        const session = index % 2 === 0 ? client : second;
        replies.push(session.track(event, id));
        // The server has the change before the other session sends the next one.
        await session.settle();
    }
    expect(replies.map(({ length }) => length)).toEqual(expected.sent.map(() => 0));
    release();
    await until(() => replies.every(({ length }) => length > 0), "every reply");
    for (const [{ envelope }] of replies) {
        expect(envelope).toMatchObject({ args: [ok] });
    }
    expect(server.row("SELECT active FROM monitor WHERE id = ?", id)).toEqual({ active: expected.active });
    await until(() => stored(id).length > expected.checks, "the check after a resume");
    // Long enough for a check that should not happen.
    await Bun.sleep(300);
    expect(stored(id)).toHaveLength(1 + expected.checks);
});

test("a delete waits for every edit before it, and the changes behind it find no monitor", async () => {
    statuses["/failing"] = 500;
    const release = hold("/hook");
    const id = await add("/failing");
    await isRequested("/hook");
    const mark = client.mark();
    const edits = ["/first", "/second"].map((path) => client.track("editMonitor", payload(path, { id })));
    await client.settle();
    const removal = second.track("deleteMonitor", id, false);
    await second.settle();
    const late = [
        client.track("resumeMonitor", id),
        client.track("pauseMonitor", id),
        client.track("editMonitor", payload("/late", { id })),
    ];
    await client.settle();
    const replies = [...edits, removal, ...late];
    expect(replies.map(({ length }) => length)).toEqual([0, 0, 0, 0, 0, 0]);
    release();
    await until(() => replies.every(({ length }) => length > 0), "every reply");
    for (const [{ envelope }] of [...edits, removal]) {
        expect(envelope).toMatchObject({ args: [ok] });
    }
    // The same answer as for a monitor that never existed.
    for (const [{ envelope }] of late) {
        expect(envelope).toMatchObject({ args: [{ ok: false, msg: "You do not own this monitor." }] });
    }
    expect(server.query("SELECT id FROM monitor WHERE id = ?", id)).toEqual([]);
    await client.settle();
    expect(stored(id)).toEqual([]);
    expect(client.since(mark, "deleteMonitorFromList").map(({ args }) => args)).toEqual([[id]]);
});

test("a deleted monitor does not come back into the list with a change before the delete", async () => {
    statuses["/failing"] = 500;
    const release = hold("/hook");
    const mark = client.mark();
    const ids: Array<number> = [];
    for (let index = 0; index < 20; index++) {
        ids.push(await add("/failing"));
    }
    await isRequested("/hook", ids.length);
    const replies = ids.flatMap((id, index) => [
        client.track(index % 2 === 0 ? "pauseMonitor" : "resumeMonitor", id),
        client.track("deleteMonitor", id, false),
    ]);
    await client.settle();
    expect(replies.every(({ length }) => length === 0)).toBe(true);
    release();
    await until(() => replies.every(({ length }) => length > 0), "every reply");
    await client.settle();
    const lastEvents = ids.map(
        (id) =>
            client
                .since(mark)
                .filter(
                    ({ event, args: [value] }) =>
                        (event === "deleteMonitorFromList" && value === id) ||
                        (event === "updateMonitorIntoList" && String(id) in record(value))
                )
                .at(-1)?.event
    );
    expect(lastEvents).toEqual(ids.map(() => "deleteMonitorFromList"));
});

test("a delete of a group with its monitors spares those that an edit before it has moved out", async () => {
    statuses["/failing"] = 500;
    const group = await add("", { type: "group", name: "Group" });
    // A late one would already find the child down. The resume below would then wait for the alert that is held.
    await until(() => stored(group).length > 0, "the first check of the group");
    const child = await add("/failing", { parent: group, notificationIDList: {} });
    await until(() => stored(child).length > 0, "the first check of the child");
    const release = hold("/hook");
    // The group goes down, so its alert is going out.
    expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
    await isRequested("/hook");
    const restart = client.track("resumeMonitor", group);
    await client.settle();
    const edit = client.track("editMonitor", payload("/edited", { id: group }));
    await client.settle();
    const removal = second.track("deleteMonitor", group, true);
    await second.settle();
    const replies = [restart, edit, removal];
    expect(replies.map(({ length }) => length)).toEqual([0, 0, 0]);
    release();
    await until(() => replies.every(({ length }) => length > 0), "every reply");
    for (const [{ envelope }] of replies) {
        expect(envelope).toMatchObject({ args: [ok] });
    }
    expect(server.query("SELECT id, parent FROM monitor")).toEqual([{ id: child, parent: null }]);
});

test.each([
    { sent: ["pauseMonitor", "pauseMonitor", "resumeMonitor"], refused: 0, checks: 2 },
    { sent: ["resumeMonitor", "resumeMonitor", "pauseMonitor"], refused: 1, checks: 1 },
])("a change that fails does not hold up the one after it: $sent", async ({ sent, refused, checks }) => {
    statuses["/failing"] = 500;
    const release = hold("/hook");
    const id = await add("/failing");
    await isRequested("/hook");
    // The first one waits for the alert, so the other two wait behind it.
    const first = client.track(sent[0], id);
    await client.settle();
    write(
        `CREATE TRIGGER refuse BEFORE UPDATE OF active ON monitor WHEN NEW.active = ${refused}
         BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`
    );
    const [failing, last] = sent.slice(1).map((event) => client.track(event, id));
    await client.settle();
    expect([first.length, failing.length, last.length]).toEqual([0, 0, 0]);
    release();
    await until(() => failing.length > 0 && last.length > 0, "every reply");
    write("DROP TRIGGER refuse");
    expect(first[0].envelope).toMatchObject({ args: [ok] });
    expect(failing[0].envelope).toMatchObject({ args: [{ ok: false }] });
    expect(last[0].envelope).toMatchObject({ args: [ok] });
    expect(server.row("SELECT active FROM monitor WHERE id = ?", id)).toEqual({ active: 1 - refused });
    await until(() => stored(id).length >= checks, `${checks} results`);
});

test("an alert that is slow holds up no other monitor", async () => {
    statuses["/failing"] = 500;
    const release = hold("/hook");
    const failing = await add("/failing");
    await isRequested("/hook");
    const mark = client.mark();
    const other = await add("/other");
    await client.next(mark, "heartbeat", isBeat(other));
    await add("", { type: "push", pushToken: "other" });
    expect(await push("other")).toEqual([200, ok]);
    const waiting = client.track("pauseMonitor", failing);
    await client.settle();
    expect(await client.request("pauseMonitor", other)).toMatchObject(ok);
    expect(waiting).toEqual([]);
    expect(client.since(mark, "heartbeat").filter(({ args }) => isBeat(failing)(args))).toEqual([]);
    release();
    await client.next(mark, "heartbeat", isBeat(failing));
    await until(() => waiting.length > 0, "a reply to the pause");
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

// The last two, because they close the connections.
test("an edit and a server start go on with the retries that a monitor has used", async () => {
    statuses["/failing"] = 500;
    const values = { maxretries: 2, retryInterval: 3600 };
    const id = await add("/failing", values);
    await until(() => stored(id).length > 0, "the first result");
    expect(await client.request("editMonitor", payload("/failing", { ...values, id }))).toMatchObject(ok);
    await until(() => stored(id).length > 1, "the result after the edit");
    expect(stored(id)).toEqual([PENDING, PENDING]);
    await restart();
    await until(() => stored(id).length > 2, "the result after the start");
    expect(stored(id)).toEqual([PENDING, PENDING, DOWN]);
});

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

    let isStopped = false;
    const restarted = restart(() => {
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
});
