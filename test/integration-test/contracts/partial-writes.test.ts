import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, credentials, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

/** What stays stored when one write of a change fails. `database.test.ts` has the changes that are one transaction. */

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

const failed = { ok: false, msg: expect.stringContaining("injected failure") };
const sqlTime = (iso: string) => iso.replace("T", " ").replace("Z", "");

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

function write(sql: string) {
    const database = new Database(server.databasePath, { strict: true });
    try {
        database.run(sql);
    } finally {
        database.close();
    }
}

/** Requests a change while SQLite refuses the writes that match, such as `INSERT ON tag WHEN NEW.id = 2`. */
async function refusing(writes: string, event: string, ...args: Array<unknown>) {
    write(`CREATE TRIGGER refused BEFORE ${writes} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
    const reply = await client.request(event, ...args);
    write("DROP TRIGGER refused");
    return reply;
}

const add = async (values: Fields) =>
    number(record(await client.request("add", monitorPayload({ type: "manual", active: false, ...values }))).monitorID);
const save = async (event: string, values: Fields) => number(record(await client.request(event, values, null)).id);

const links = () => server.query("SELECT monitor_id, notification_id FROM monitor_notification ORDER BY id");
const notifications = () => [server.query("SELECT id, name FROM notification"), links()];
const parents = () => server.query("SELECT id, parent FROM monitor ORDER BY id");

const tagsAndNotifications = () => [
    links(),
    server.query("SELECT id, name FROM notification"),
    server.query("SELECT tag_id, monitor_id, value FROM monitor_tag"),
    server.query("SELECT id, name FROM tag"),
];

beforeEach(async () => {
    for (const [table, event] of [
        ["maintenance", "deleteMaintenance"],
        ["monitor", "deleteMonitor"],
        ["notification", "deleteNotification"],
        ["proxy", "deleteProxy"],
    ]) {
        for (const { id } of server.query(`SELECT id FROM ${table}`)) {
            await client.request(event, id);
        }
    }
});

describe("applying to all monitors", () => {
    const secondLink = "INSERT ON monitor_notification WHEN EXISTS (SELECT 1 FROM monitor_notification)";

    test("a new notification, which is stored once when the user saves it again", async () => {
        const monitors = [await add({}), await add({})];
        const values = { name: "All", type: "webhook", applyExisting: true };
        expect(await refusing(secondLink, "addNotification", values, null)).toEqual(failed);
        expect(notifications()).toEqual([[], []]);
        const id = await save("addNotification", values);
        expect(notifications()).toEqual([
            [{ id, name: "All" }],
            monitors.map((monitor) => ({ monitor_id: monitor, notification_id: id })),
        ]);
    });

    test("a changed notification", async () => {
        const monitors = [await add({}), await add({})];
        const id = await save("addNotification", { name: "Before", type: "webhook" });
        const values = { name: "After", type: "webhook", applyExisting: true };
        expect(await refusing(secondLink, "addNotification", values, id)).toEqual(failed);
        expect(notifications()).toEqual([[{ id, name: "Before" }], []]);
        expect(await client.request("addNotification", values, id)).toMatchObject({ ok: true, id });
        expect(notifications()).toEqual([
            [{ id, name: "After" }],
            monitors.map((monitor) => ({ monitor_id: monitor, notification_id: id })),
        ]);
    });

    test("a proxy, which also becomes the default", async () => {
        await add({});
        await add({});
        const values = { protocol: "http", host: "proxy.test", port: 8080, auth: false, active: true, default: true };
        const original = await save("addProxy", values);
        const proxies = () => server.query('SELECT id, "default" AS chosen FROM proxy ORDER BY id');

        expect(await refusing("INSERT ON proxy", "addProxy", values, null)).toEqual(failed);
        expect(proxies()).toEqual([{ id: original, chosen: 1 }]);

        const secondUse = "UPDATE ON monitor WHEN EXISTS (SELECT 1 FROM monitor WHERE proxy_id IS NOT NULL)";
        expect(await refusing(secondUse, "addProxy", { ...values, applyExisting: true }, null)).toEqual(failed);
        expect(proxies()).toEqual([{ id: original, chosen: 1 }]);
        expect(server.query("SELECT proxy_id FROM monitor")).toEqual([{ proxy_id: null }, { proxy_id: null }]);
    });
});

describe("deleting", () => {
    test.each([
        [
            "addProxy",
            "deleteProxy",
            "proxy",
            "proxyId",
            "proxy_id",
            { protocol: "http", host: "p.test", port: 80, auth: false, active: true, default: false },
        ],
        [
            "addDockerHost",
            "deleteDockerHost",
            "docker_host",
            "docker_host",
            "docker_host",
            { name: "Host", dockerType: "tcp", dockerDaemon: "tcp://docker.test:2375" },
        ],
        [
            "addRemoteBrowser",
            "deleteRemoteBrowser",
            "remote_browser",
            "remote_browser",
            "remote_browser",
            { name: "Browser", url: "ws://browser.test" },
        ],
    ])("%s, then a refused %s", async (create, remove, table, field, column, values) => {
        const id = await save(create, values);
        const monitorID = await add({ [field]: id });
        const used = () => server.row(`SELECT ${column} AS used FROM monitor WHERE id = ?`, monitorID)?.used;
        expect(used()).toBe(id);
        expect(await refusing(`DELETE ON ${table}`, remove, id)).toEqual(failed);
        expect(server.query(`SELECT id FROM ${table}`)).toEqual([{ id }]);
        expect(used()).toBe(id);
        expect(await client.request(remove, id)).toMatchObject({ ok: true });
    });

    test("a tag and a notification that a monitor uses", async () => {
        const notification = await save("addNotification", { name: "Used", type: "webhook" });
        const monitor = await add({ notificationIDList: { [notification]: true } });
        const { tag } = record(await client.request("addTag", { name: "Used", color: "#000000" }));
        const tagID = number(record(tag).id);
        expect(await client.request("addMonitorTag", tagID, monitor, "value")).toMatchObject({ ok: true });
        const before = [
            [{ monitor_id: monitor, notification_id: notification }],
            [{ id: notification, name: "Used" }],
            [{ tag_id: tagID, monitor_id: monitor, value: "value" }],
            [{ id: tagID, name: "Used" }],
        ];
        expect(tagsAndNotifications()).toEqual(before);
        expect(await refusing("DELETE ON tag", "deleteTag", tagID)).toEqual(failed);
        expect(tagsAndNotifications()).toEqual(before);
        expect(await refusing("DELETE ON notification", "deleteNotification", notification)).toEqual(failed);
        expect(tagsAndNotifications()).toEqual(before);
        await client.request("deleteTag", tagID);
        await client.request("deleteNotification", notification);
        expect(tagsAndNotifications()).toEqual([[], [], [], []]);
    });

    test("a group, with and without its monitors", async () => {
        const group = await add({ type: "group", name: "Group" });
        const [first, second] = [await add({ parent: group }), await add({ parent: group })];
        expect(await refusing(`DELETE ON monitor WHEN OLD.id = ${second}`, "deleteMonitor", group, true)).toEqual(
            failed
        );
        // Bug #427: the first monitor is gone.
        expect(parents()).toEqual([
            { id: group, parent: null },
            { id: second, parent: group },
        ]);
        expect(first).toBeLessThan(second);
        expect(await refusing("DELETE ON monitor", "deleteMonitor", group, false)).toEqual(failed);
        // Bug #427: the group stays, but it is empty.
        expect(parents()).toEqual([
            { id: group, parent: null },
            { id: second, parent: null },
        ]);
    });
});

describe("a maintenance that cannot be stored", () => {
    test.each(["maintenance", "monitor_maintenance"])("is not listed if %s refuses a new one", async (table) => {
        const monitors = [{ id: await add({}) }];
        const writes = `INSERT ON ${table}`;
        expect(await refusing(writes, "addMaintenance", manualMaintenance, { monitors })).toEqual(failed);
        expect(server.query("SELECT id FROM maintenance")).toEqual([]);
        const position = await client.settle();
        expect(await client.request("getMaintenanceList")).toMatchObject({ ok: true });
        expect(await client.next(position, "maintenanceList")).toEqual([{}]);
    });

    test("keeps its state for a refused pause, resume, edit and delete", async () => {
        const monitors = [{ id: await add({}) }];
        const reply = record(await client.request("addMaintenance", manualMaintenance, { monitors }));
        const id = number(reply.maintenanceID);
        const state = async () => ({
            shown: await client.request("getMaintenance", id),
            stored: [server.query("SELECT * FROM maintenance"), server.query("SELECT * FROM monitor_maintenance")],
        });
        const running = await state();
        expect(running.shown).toMatchObject({ maintenance: { status: "under-maintenance" } });
        const edit = { ...manualMaintenance, id, title: "Edited" };
        const changes: Array<[string, string, ...Array<unknown>]> = [
            ["UPDATE ON maintenance", "pauseMaintenance", id],
            ["UPDATE ON maintenance", "editMaintenance", edit, { monitors: [] }],
            ["DELETE ON maintenance", "deleteMaintenance", id],
        ];
        for (const [writes, event, ...args] of changes) {
            expect([event, await refusing(writes, event, ...args)]).toEqual([event, failed]);
            expect([event, await state()]).toEqual([event, running]);
        }

        await client.request("pauseMaintenance", id);
        const paused = await state();
        expect(paused.shown).toMatchObject({ maintenance: { status: "inactive" } });
        expect(await refusing("UPDATE ON maintenance", "resumeMaintenance", id)).toEqual(failed);
        expect(await state()).toEqual(paused);
    });
});

test("a refused domain lookup keeps the old date and the record of its alerts", async () => {
    const day = 86_400_000;
    const domain = "due.com";
    const expiry = new Date(Date.now() + 5.5 * day).toISOString();
    const renewed = new Date(Date.now() + 300.5 * day).toISOString();
    let lookups = 0;
    server.outbound.respond = ({ url }) => {
        if (url === "https://data.iana.org/rdap/dns.json") {
            return Response.json({ services: [[["com"], ["https://rdap.test/"]]] });
        }
        lookups += url === `https://rdap.test/domain/${domain}` ? 1 : 0;
        return Response.json({ events: [{ eventAction: "expiration", eventDate: renewed }] });
    };
    write(`INSERT INTO domain_expiry (domain, expiry, last_check) VALUES ('${domain}', '${expiry}', '2026-01-01')`);
    write(`INSERT INTO notification_sent_history (type, monitor_id, days) VALUES ('domain:${domain}:1', 1, 7)`);
    const stored = () => [
        server.query("SELECT expiry, last_check FROM domain_expiry WHERE domain = ?", domain),
        server.query("SELECT type, days FROM notification_sent_history"),
    ];
    const before = stored();

    const values = {
        type: "http",
        url: `http://${domain}/`,
        interval: 3600,
        active: true,
        domainExpiryNotification: true,
    };
    const checked = (id: number) =>
        until(() => server.row("SELECT id FROM heartbeat WHERE monitor_id = ?", id), "the monitor was not checked");
    write("CREATE TRIGGER refused BEFORE INSERT ON domain_expiry BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
    await checked(await add(values));
    expect([lookups, stored()]).toEqual([1, before]);

    write("DROP TRIGGER refused");
    const start = sqlTime(new Date().toISOString());
    await checked(await add(values));
    expect([lookups, stored()]).toEqual([2, [[{ expiry: sqlTime(renewed), last_check: expect.any(String) }], []]]);
    expect(server.query("SELECT domain FROM domain_expiry WHERE last_check >= ?", start)).toEqual([{ domain }]);
});

describe("a password change", () => {
    test.each([
        ["the new password", "UPDATE ON user"],
        ["the end of the old sessions", "DELETE ON setting WHEN OLD.key LIKE 'session:%'"],
        ["the new session", "INSERT ON setting WHEN NEW.key LIKE 'session:%'"],
    ])("that cannot store %s changes nothing", async (_write, writes) => {
        const other = await server.connect();
        const token = await other.login();
        const mark = other.mark();
        const stored = () => [
            server.query("SELECT * FROM user"),
            server.query("SELECT * FROM setting WHERE key LIKE 'session:%' ORDER BY id"),
        ];
        const before = stored();

        const change = { currentPassword: credentials.password, newPassword: "contract-password-2" };
        expect(await refusing(writes, "changePassword", change)).toEqual({ ...failed, msgi18n: false });
        expect(stored()).toEqual(before);

        await other.settle();
        expect(other.since(mark, "refresh")).toEqual([]);
        for (const [event, login] of [
            ["login", credentials],
            ["loginByToken", token],
        ]) {
            const next = await server.connect();
            expect(await next.request(String(event), login)).toMatchObject({ ok: true });
        }
    });
});
