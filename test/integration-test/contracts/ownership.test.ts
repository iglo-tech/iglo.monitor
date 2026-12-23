import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sessionEvents } from "./events";
import { ContractServer, number, otherUsername, record } from "./harness";
import type { Client, Fields } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let admin: Client;
let other: Client;

const docker = { name: "Docker", dockerType: "tcp", dockerDaemon: "tcp://docker.test:2375" };
const proxy = { protocol: "http", host: "proxy.test", port: 8080, auth: false };
const browser = { name: "Browser", url: "ws://browser.test" };
const hook = { name: "Hook", type: "webhook" };
const push = (token: string) => monitorPayload({ type: "push", pushToken: token, interval: 3600 });

const refused = (msg: string) => ({ ok: false, msg });
const done = (msg: string) => ({ ok: true, msg, msgi18n: true });

beforeAll(async () => {
    ({ server, client: admin } = await ContractServer.startWithAdmin());
    const rows: Array<[string, ...Array<unknown>]> = [
        ["add", push("admin")],
        ["addMaintenance", { ...manualMaintenance, active: false }, { monitors: [{ id: 1 }] }],
        ["addNotification", hook, null],
        ["addProxy", { ...proxy, default: true }, null],
        ["addDockerHost", docker, null],
        ["addRemoteBrowser", browser, null],
        ["addAPIKey", { name: "Key", active: true, expires: null }],
        ["addAPIKey", { name: "Disabled", active: true, expires: null }],
        ["disableAPIKey", 2],
        ["addTag", { name: "Tag", color: "#111111" }],
        ["addMonitorTag", 1, 1, "stored"],
    ];
    for (const [event, ...args] of rows) {
        expect(await admin.request(event, ...args)).toMatchObject({ ok: true });
    }
    // The list follows its reply, and the statistics can arrive after the answer to the push. A test below expects silence.
    await admin.next(0, "apiKeyList", ([keys]) => Array.isArray(keys) && keys.some((key) => record(key).active === 0));
    const mark = admin.mark();
    await fetch(`${server.url}/api/push/admin?msg=hello`);
    await admin.next(mark, "uptime", ([, period]) => period === "1y");
    other = await server.connectOtherAccount();
});

afterAll(() => server?.dispose());

test("a login does not show the rows of another account", () => {
    const empty = {
        monitorList: [{}],
        maintenanceList: [{}],
        notificationList: [[]],
        proxyList: [[]],
        dockerHostList: [[]],
        remoteBrowserList: [[]],
        apiKeyList: [[]],
    };
    const lists = other.since(0, ...Object.keys(empty));
    expect(lists).toHaveLength(Object.keys(empty).length);
    expect(Object.fromEntries(lists.map(({ event, args }) => [event, args]))).toEqual(empty);
    expect(other.since(0, "heartbeatList", "heartbeat", "uptime")).toEqual([]);
});

test("an event about a row of another account changes nothing and tells its owner nothing", async () => {
    const notOwner = refused("You do not own this monitor.");
    const noMaintenance = refused("Maintenance not found");
    const cases: Array<[keyof typeof sessionEvents, Fields, Array<unknown>?]> = [
        ["editMonitor", refused("Permission denied.")],
        ["addMonitorTag", notOwner, [1, 1, "added"]],
        ["editMonitorTag", notOwner, [1, 1, "changed"]],
        ["deleteMonitorTag", notOwner, [1, 1, "stored"]],
        ["pauseMonitor", notOwner],
        ["resumeMonitor", notOwner],
        ["clearHeartbeats", notOwner],
        ["getMonitorChartData", notOwner],
        ["getMonitor", refused(expect.any(String))],
        ["getMonitorBeats", { ok: true, data: [] }],
        ["getMonitorScreenshot", { ok: false }],
        ["monitorImportantHeartbeatListCount", { ok: true, count: 0 }],
        ["monitorImportantHeartbeatListPaged", { ok: true, data: [] }],
        ["monitorImportantHeartbeatListPaged", { ok: true, data: [] }, [null, 0, 10]],
        ["clearEvents", { ok: true }],
        ["clearStatistics", { ok: true }],
        ["deleteMonitor", done("successDeleted")],
        ["deleteMonitor", done("successDeleted"), [1, true]],
        ["editMaintenance", noMaintenance],
        ["addMonitorMaintenance", noMaintenance],
        ["getMaintenance", noMaintenance],
        ["getMonitorMaintenance", noMaintenance],
        ["pauseMaintenance", noMaintenance],
        ["resumeMaintenance", noMaintenance],
        ["deleteMaintenance", noMaintenance],
        ["addMaintenance", refused("Relation not found"), [manualMaintenance, { monitors: [{ id: 1 }] }]],
        ["addNotification", refused("notification not found"), [hook, 1]],
        ["deleteNotification", refused("notification not found")],
        ["addProxy", refused("proxy not found"), [proxy, 1]],
        ["deleteProxy", refused("proxy not found")],
        ["addDockerHost", refused("docker host not found"), [docker, 1]],
        ["deleteDockerHost", refused("docker host not found")],
        ["addRemoteBrowser", refused("Remote browser not found"), [browser, 1]],
        ["deleteRemoteBrowser", refused("Remote Browser not found")],
        ["disableAPIKey", done("successDisabled")],
        ["enableAPIKey", done("successEnabled"), [2]],
        ["deleteAPIKey", done("successDeleted")],
        ["add", refused(expect.any(String)), [monitorPayload({ proxyId: 1 })]],
    ];
    const stored = server.dump();
    const mark = await admin.settle();
    for (const [event, reply, args = sessionEvents[event].args] of cases) {
        expect({ event, reply: await other.request(event, ...args) }).toEqual({ event, reply });
        expect({ event, stored: server.dump() }).toEqual({ event, stored });
    }
    await admin.settle();
    expect(admin.since(mark)).toEqual([]);
});

test("a new monitor or maintenance gets its own ID, whatever ID the client sends", async () => {
    const tables = { monitor: "SELECT * FROM monitor", maintenance: "SELECT * FROM maintenance" };
    const stored = { monitor: server.query(tables.monitor), maintenance: server.query(tables.maintenance) };
    const ids: Array<number> = [];
    for (const [client, sent] of [
        [other, 1],
        [other, "1"],
        [other, 999],
        [admin, 1],
    ] as const) {
        const monitor = record(await client.request("add", { ...push(`new-${ids.length}`), id: sent }));
        const window = { ...manualMaintenance, active: false, id: sent };
        const maintenance = record(await client.request("addMaintenance", window, { monitors: [] }));
        expect([monitor, maintenance]).toMatchObject([{ ok: true }, { ok: true }]);
        const created = [number(monitor.monitorID), number(maintenance.maintenanceID)];
        expect(created).not.toContain(Number(sent));
        ids.push(created[0]);
        const owner = client === admin ? 1 : 2;
        expect(server.row("SELECT user_id FROM monitor WHERE id = ?", created[0])).toEqual({ user_id: owner });
        expect(server.row("SELECT user_id FROM maintenance WHERE id = ?", created[1])).toEqual({ user_id: owner });
        expect(await client.request("deleteMaintenance", created[1])).toMatchObject({ ok: true });
        expect(await client.request("deleteMonitor", created[0])).toMatchObject({ ok: true });
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect({ monitor: server.query(tables.monitor), maintenance: server.query(tables.maintenance) }).toEqual(stored);
});

test("changes and heartbeats are sent only to the account that owns the row", async () => {
    const mark = admin.mark();
    const created = record(await other.request("add", push("other")));
    const id = number(created.monitorID);
    const maintenance = record(await other.request("addMaintenance", manualMaintenance, { monitors: [{ id }] }));
    const steps: Array<[string, string, ...Array<unknown>]> = [
        ["updateMonitorIntoList", "editMonitor", { ...push("other"), id, name: "Edited" }],
        ["updateMonitorIntoList", "pauseMonitor", id],
        ["updateMonitorIntoList", "resumeMonitor", id],
        ["monitorList", "getMonitorList"],
        [
            "maintenanceList",
            "editMaintenance",
            { ...manualMaintenance, id: maintenance.maintenanceID },
            { monitors: [] },
        ],
        ["maintenanceList", "pauseMaintenance", maintenance.maintenanceID],
        ["maintenanceList", "resumeMaintenance", maintenance.maintenanceID],
        ["maintenanceList", "deleteMaintenance", maintenance.maintenanceID],
        ["notificationList", "addNotification", hook, null],
        ["proxyList", "addProxy", proxy, null],
        ["dockerHostList", "addDockerHost", docker, null],
        ["remoteBrowserList", "addRemoteBrowser", browser, null],
        ["apiKeyList", "addAPIKey", { name: "Key", active: true, expires: null }],
    ];
    for (const [list, event, ...args] of steps) {
        const before = other.mark();
        expect([event, await other.request(event, ...args)]).toEqual([event, expect.objectContaining({ ok: true })]);
        await other.next(before, list);
    }
    const before = other.mark();
    await fetch(`${server.url}/api/push/other?status=down`);
    await other.next(before, "heartbeat");
    await other.next(before, "uptime");
    await other.request("add", monitorPayload({ type: "manual", manual_status: 1 }));
    await other.next(before, "heartbeat", ([beat]) => record(beat).monitorID !== id);
    other.send("cloudflared_join");
    await other.next(before, "cloudflared_token");
    const again = await server.connect();
    await again.login(otherUsername);
    expect(again.since(0, "heartbeatList")).toHaveLength(2);
    expect(await other.request("deleteMonitor", id)).toMatchObject({ ok: true });
    await other.next(before, "deleteMonitorFromList");
    await admin.settle();
    expect(admin.since(mark)).toEqual([]);
});

/** What a change for all monitors of the other account could reach. */
const adminRows = () => [
    server.row("SELECT * FROM monitor WHERE id = 1"),
    server.query("SELECT * FROM monitor_notification WHERE monitor_id = 1"),
    server.row("SELECT * FROM proxy WHERE id = 1"),
];

test("a notification or proxy for all existing monitors is applied only to those of the same account", async () => {
    const stored = adminRows();
    const created = record(await other.request("add", push("applied")));
    const id = number(created.monitorID);
    const everywhere = { applyExisting: true, default: true, isDefault: true };
    const notification = record(await other.request("addNotification", { ...hook, ...everywhere }, null));
    const added = record(await other.request("addProxy", { ...proxy, ...everywhere }, null));
    const { monitor } = record(await other.request("getMonitor", id));
    expect(monitor).toMatchObject({ notificationIDList: { [number(notification.id)]: true }, proxyId: added.id });
    expect(adminRows()).toEqual(stored);
});

test("an event of another account leaves a running monitor and maintenance running", async () => {
    const group = number(
        record(await admin.request("add", monitorPayload({ type: "group", active: false }))).monitorID
    );
    const manual = monitorPayload({ type: "manual", manual_status: 1, parent: group, active: false });
    const id = number(record(await admin.request("add", manual)).monitorID);
    const window = record(await admin.request("addMaintenance", manualMaintenance, { monitors: [{ id }] }));
    const maintenance = number(window.maintenanceID);
    // The product allows no interval below 20 seconds.
    const database = new Database(server.databasePath, { strict: true });
    database.run("UPDATE monitor SET interval = 0.2 WHERE id = ?", [id]);
    database.close();
    expect(await admin.request("resumeMonitor", group)).toMatchObject({ ok: true });
    expect(await admin.request("resumeMonitor", id)).toMatchObject({ ok: true });

    const underMaintenance = 3;
    const cases: Array<[string, ...Array<unknown>]> = [
        ["editMonitor", { ...manual, id }],
        ["pauseMonitor", id],
        ["pauseMonitor", group],
        ["resumeMonitor", id],
        ["clearHeartbeats", id],
        ["clearEvents", id],
        ["clearStatistics"],
        ["editMaintenance", { ...manualMaintenance, id: maintenance, active: false }, { monitors: [] }],
        ["addMonitorMaintenance", maintenance, []],
        ["pauseMaintenance", maintenance],
        ["resumeMaintenance", maintenance],
        ["deleteMaintenance", maintenance],
        ["deleteMonitor", group, true],
        ["deleteMonitor", group, false],
        ["deleteMonitor", id, false],
        ["deleteMonitor", id],
    ];
    for (const [event, ...args] of cases) {
        await other.request(event, ...args);
        // The first beat may have been due already, so the second one shows that the timer still runs.
        for (const beat of ["first", "second"]) {
            const mark = admin.mark();
            const [heartbeat] = await admin
                .next(mark, "heartbeat", ([value]) => record(value).monitorID === id)
                .catch(() => [null]);
            expect({ event, args, beat, heartbeat }).toMatchObject({ heartbeat: { status: underMaintenance } });
        }
    }
    const reply = record(await admin.request("getMaintenance", maintenance));
    expect(reply.maintenance).toMatchObject({ active: true, status: "under-maintenance" });

    expect(await admin.request("deleteMonitor", id)).toMatchObject({ ok: true });
    const mark = admin.mark();
    await Bun.sleep(1500);
    expect(admin.since(mark, "heartbeat")).toEqual([]);
});
