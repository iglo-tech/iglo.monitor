import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let admin: Client;
let other: Client;

// A key of the translations is marked as one.
const refused = (msg: string) => ({ ok: false, msg, ...(msg === "notificationNotFound" && { msgi18n: true }) });
const docker = (host: unknown, values: Fields = {}) =>
    monitorPayload({ type: "docker", docker_container: "web", docker_host: number(host), interval: 3600, ...values });

const push = (values: Fields) => monitorPayload({ type: "push", interval: 3600, ...values });
const rows = () => [
    server.query("SELECT * FROM monitor"),
    server.query("SELECT monitor_id, notification_id FROM monitor_notification"),
];

async function addHost(client: Client, name: string) {
    const host = { name, dockerType: "tcp", dockerDaemon: `tcp://${name}.test:2375` };
    return number(record(await client.request("addDockerHost", host, null)).id);
}

async function addBrowser(client: Client) {
    const browser = { name: "Browser", url: "ws://browser.test" };
    return number(record(await client.request("addRemoteBrowser", browser, null)).id);
}

async function addProxy(client: Client) {
    const proxy = { protocol: "http", host: "proxy.test", port: 8080, auth: false, active: true };
    return number(record(await client.request("addProxy", proxy, null)).id);
}

async function add(client: Client, values: Fields) {
    const reply = record(await client.request("add", values));
    expect(reply).toMatchObject({ ok: true });
    return number(reply.monitorID);
}

/** Changes rows the way an old version may have left them, without foreign key checks. */
function write(sql: string, ...params: Array<string | number | null>) {
    const database = new Database(server.databasePath, { strict: true });
    database.run(sql, params);
    database.close();
}

const lastBeat = (id: number) =>
    server.query("SELECT status, msg FROM heartbeat WHERE monitor_id = ? ORDER BY id DESC LIMIT 1", id)[0];
const contacted = (host: string) => server.outbound.requests.filter(({ url }) => url.includes(`//${host}.test`));

beforeAll(async () => {
    ({ server, client: admin } = await ContractServer.startWithAdmin());
    server.outbound.respond = () => Response.json({ State: { Running: true, Health: { Status: "healthy" } } });
    other = await server.connectOtherAccount();
});

afterAll(() => server?.dispose());

test("a monitor cannot be saved with a Docker host of another account", async () => {
    const adminHost = await addHost(admin, "saved-admin");
    const own = await add(other, docker(await addHost(other, "saved-other")));
    const stored = server.dump();
    for (const host of [adminHost, String(adminHost)]) {
        const values = { ...docker(adminHost), docker_host: host };
        expect(await other.request("add", values)).toEqual(refused("docker host not found"));
        expect(await other.request("editMonitor", { ...values, id: own })).toEqual(refused("docker host not found"));
        const push = { ...values, type: "push", pushToken: "unused" };
        expect(await other.request("add", push)).toEqual(refused("docker host not found"));
    }
    expect(server.query("SELECT * FROM monitor")).toEqual(stored.monitor);
    expect(contacted("saved-admin")).toEqual([]);
    expect(contacted("saved-other")).toHaveLength(1);
});

test("a monitor cannot be saved with a remote browser of another account", async () => {
    const adminBrowser = await addBrowser(admin);
    const ownBrowser = await addBrowser(other);
    const own = await add(other, push({ remote_browser: ownBrowser }));
    const missing = number(server.row("SELECT seq FROM sqlite_sequence WHERE name = 'remote_browser'")?.seq) + 1;
    const stored = rows();
    for (const browser of [adminBrowser, String(adminBrowser), missing]) {
        const values = push({ remote_browser: browser });
        expect(await other.request("add", values)).toEqual(refused("Remote browser not found"));
        expect(await other.request("editMonitor", { ...values, id: own })).toEqual(refused("Remote browser not found"));
    }
    expect(rows()).toEqual(stored);
    expect(await other.request("editMonitor", push({ id: own, remote_browser: null }))).toMatchObject({ ok: true });
});

test("a monitor cannot be saved with a remote browser without an owner, which no check could use", async () => {
    const browsers = [await addBrowser(admin), await addBrowser(admin)];
    const own = await add(admin, push({}));
    write("UPDATE remote_browser SET user_id = NULL WHERE id = ?", browsers[0]);
    write("UPDATE remote_browser SET user_id = 999 WHERE id = ?", browsers[1]);
    const stored = rows();
    for (const browser of browsers) {
        const values = push({ remote_browser: browser });
        expect(await admin.request("add", values)).toEqual(refused("Remote browser not found"));
        expect(await admin.request("editMonitor", { ...values, id: own })).toEqual(refused("Remote browser not found"));
    }
    expect(rows()).toEqual(stored);
});

const noProxy = refused("Assigned proxy is unavailable for this monitor");

test("a monitor cannot be saved with a proxy that is missing or of another account", async () => {
    const adminProxy = await addProxy(admin);
    const own = await add(other, push({ proxyId: await addProxy(other) }));
    const missing = number(server.row("SELECT seq FROM sqlite_sequence WHERE name = 'proxy'")?.seq) + 1;
    const stored = rows();
    for (const proxyId of [adminProxy, String(adminProxy), missing]) {
        for (const values of [push({ proxyId }), monitorPayload({ proxyId })]) {
            expect(await other.request("add", values)).toEqual(noProxy);
            expect(await other.request("editMonitor", { ...values, id: own })).toEqual(noProxy);
        }
    }
    expect(rows()).toEqual(stored);
    expect(await other.request("editMonitor", push({ id: own, proxyId: null }))).toMatchObject({ ok: true });
});

test("a proxy whose owner is gone can be saved, but not for a monitor that would use it", async () => {
    const proxyId = await addProxy(admin);
    write("UPDATE proxy SET user_id = 999 WHERE id = ?", proxyId);
    const id = await add(admin, push({ proxyId }));
    expect(server.row("SELECT proxy_id FROM monitor WHERE id = ?", id)).toEqual({ proxy_id: proxyId });
    const stored = rows();
    expect(await admin.request("add", monitorPayload({ proxyId }))).toEqual(noProxy);
    expect(await admin.request("editMonitor", monitorPayload({ id, proxyId }))).toEqual(noProxy);
    expect(rows()).toEqual(stored);
});

test("a monitor cannot be saved with a parent or notification of another account", async () => {
    const group = await add(admin, monitorPayload({ type: "group", name: "Admin group", interval: 3600 }));
    const hook = { name: "Hook", type: "webhook" };
    const adminHook = number(record(await admin.request("addNotification", hook, null)).id);
    const ownGroup = await add(other, monitorPayload({ type: "group", interval: 3600 }));
    const ownHook = number(record(await other.request("addNotification", hook, null)).id);
    const own = await add(other, push({ parent: ownGroup, notificationIDList: { [ownHook]: true } }));

    const stored = rows();
    const cases: Array<[Fields, string]> = [
        [{ parent: group }, "Invalid Monitor Group"],
        [{ notificationIDList: { [ownHook]: true, [adminHook]: true } }, "notificationNotFound"],
    ];
    for (const [values, msg] of cases) {
        expect(await other.request("add", push(values))).toEqual(refused(msg));
        expect(await other.request("editMonitor", push({ id: own, ...values }))).toEqual(refused(msg));
    }
    expect(rows()).toEqual(stored);

    const unselected = push({ id: own, parent: ownGroup, notificationIDList: { [ownHook]: true, [adminHook]: false } });
    expect(await other.request("editMonitor", unselected)).toMatchObject({ ok: true });
    expect(rows()[1]).toEqual(stored[1]);
});

test("a monitor cannot be saved with an ID that does not exist yet", async () => {
    const own = await add(other, push({}));
    const next = (table: string) =>
        number(server.row("SELECT seq FROM sqlite_sequence WHERE name = ?", table)?.seq) + 1;
    const stored = rows();
    const cases: Array<[Fields, string]> = [
        [{ docker_host: next("docker_host") }, "docker host not found"],
        [{ parent: next("monitor") }, "Invalid Monitor Group"],
        [{ parent: String(next("monitor")) }, "Invalid Monitor Group"],
        [{ notificationIDList: { [next("notification")]: true } }, "notificationNotFound"],
    ];
    for (const [values, msg] of cases) {
        expect(await other.request("add", push(values))).toEqual(refused(msg));
        expect(await other.request("editMonitor", push({ id: own, ...values }))).toEqual(refused(msg));
    }
    expect(rows()).toEqual(stored);

    // Clearing the statistics waits for the slow request and holds back later events, so both accounts save at once.
    const { respond } = server.outbound;
    server.outbound.respond = async () => {
        await Bun.sleep(300);
        return new Response();
    };
    const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/", webhookContentType: "json" };
    const slow = admin.request("testNotification", hook);
    const cleared = admin.request("clearStatistics");
    const id = next("monitor");
    const [edited, created] = await Promise.all([
        other.request("editMonitor", push({ id: own, parent: id })),
        add(admin, monitorPayload({ type: "group", interval: 3600 })),
    ]);
    await Promise.all([slow, cleared]);
    server.outbound.respond = respond;
    expect(created).toBe(id);
    expect(edited).toEqual(refused("Invalid Monitor Group"));
    expect(server.row("SELECT parent FROM monitor WHERE id = ?", own)).toEqual({ parent: null });
});

test("a link of an old database to a deleted notification is not sent, and is removed when the monitor is saved", async () => {
    const hook = number(record(await admin.request("addNotification", { name: "Hook", type: "webhook" }, null)).id);
    const id = await add(admin, push({ notificationIDList: { [hook]: true } }));
    const deleted = 999;
    const database = new Database(server.databasePath, { strict: true });
    database.run("PRAGMA foreign_keys = OFF");
    database.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, ?)", [id, deleted]);
    database.close();
    const links = (monitorID: number) =>
        server.query("SELECT notification_id FROM monitor_notification WHERE monitor_id = ?", monitorID);
    const monitor = record(record(await admin.request("getMonitor", id)).monitor);
    expect(monitor.notificationIDList).toEqual({ [hook]: true });

    // A page that was loaded before still has it.
    const old = { ...monitor, notificationIDList: { [hook]: true, [deleted]: true } };
    expect(await admin.request("editMonitor", old)).toMatchObject({ ok: true });
    expect(links(id)).toEqual([{ notification_id: hook }, { notification_id: deleted }]);

    expect(await admin.request("editMonitor", monitor)).toMatchObject({ ok: true });
    expect(links(id)).toEqual([{ notification_id: hook }]);
    expect(links(await add(admin, push({ notificationIDList: monitor.notificationIDList })))).toEqual(links(id));
    const unlinked = push({ notificationIDList: { [deleted]: true } });
    expect(await admin.request("add", unlinked)).toEqual(refused("notificationNotFound"));
});

test("a monitor keeps its link to a notification without an owner when it is edited or cloned", async () => {
    for (const owner of [null, 999]) {
        const reply = record(await admin.request("addNotification", { name: "Ownerless", type: "webhook" }, null));
        const notification = number(reply.id);
        const id = await add(admin, push({ notificationIDList: { [notification]: true } }));
        write("UPDATE notification SET user_id = ? WHERE id = ?", owner, notification);
        const links = (monitorID: number) =>
            server.query("SELECT notification_id FROM monitor_notification WHERE monitor_id = ?", monitorID);

        const loaded = record(record(await admin.request("getMonitor", id)).monitor);
        expect(loaded.notificationIDList).toEqual({ [notification]: true });
        const selection = { notificationIDList: loaded.notificationIDList };
        expect(await admin.request("editMonitor", push({ id, ...selection }))).toMatchObject({ ok: true });
        expect(links(id)).toEqual([{ notification_id: notification }]);
        const clone = await add(admin, push(selection));
        expect(links(clone)).toEqual([{ notification_id: notification }]);
    }
});

test("a stored monitor uses a Docker host unless the host belongs to another account", async () => {
    const hosts = {
        shared: await addHost(admin, "stored-admin"),
        ownerless: await addHost(admin, "stored-ownerless"),
    };
    const foreign = await add(other, docker(await addHost(other, "stored-other")));
    const own = await add(admin, docker(hosts.shared));
    const onOwnerlessHost = await add(admin, docker(hosts.ownerless));
    const ownerless = await add(admin, docker(hosts.shared));
    const missingOwner = await add(admin, docker(hosts.shared));
    const monitors = [foreign, own, onOwnerlessHost, ownerless, missingOwner];
    await until(() => contacted("stored-admin").length === 3, "the first checks");

    await server.restart(() => {
        // The server starts the active monitors up to a second apart, also those of the other tests.
        write("UPDATE monitor SET active = id IN (SELECT value FROM json_each(?))", JSON.stringify(monitors));
        write("UPDATE monitor SET docker_host = ? WHERE id = ?", hosts.shared, foreign);
        write("UPDATE docker_host SET user_id = 999 WHERE id = ?", hosts.ownerless);
        write("UPDATE monitor SET user_id = NULL WHERE id = ?", ownerless);
        write("UPDATE monitor SET user_id = 999 WHERE id = ?", missingOwner);
        write("DELETE FROM heartbeat");
        server.outbound.requests.length = 0;
    });
    const healthy = { status: 1, msg: "healthy" };
    await until(() => monitors.every((id) => lastBeat(id)), "a heartbeat of every monitor");
    expect(monitors.map((id) => lastBeat(id))).toEqual([
        { status: 0, msg: "Failed to load docker host config" },
        healthy,
        healthy,
        healthy,
        healthy,
    ]);
    expect(contacted("stored-admin")).toHaveLength(3);

    admin = await server.connect();
    await admin.login();
    for (const [id, host] of [
        [own, hosts.shared],
        [onOwnerlessHost, hosts.ownerless],
    ]) {
        const { monitor } = record(await admin.request("getMonitor", id));
        const edited = { ...record(monitor), name: "Edited" };
        expect(await admin.request("editMonitor", edited)).toMatchObject({ ok: true });
        await add(admin, docker(host));
    }
});
