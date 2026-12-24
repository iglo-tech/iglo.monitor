import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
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
const parents = () => server.query("SELECT id, parent FROM monitor ORDER BY id");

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
    test("a new notification", async () => {
        const [first, second] = [await add({}), await add({})];
        const values = { name: "All", type: "webhook", applyExisting: true };
        const writes = `INSERT ON monitor_notification WHEN NEW.monitor_id = ${second}`;
        expect(await refusing(writes, "addNotification", values, null)).toEqual(failed);
        // Bug #424: the notification and its first link stay.
        const [{ id }, ...others] = server.query("SELECT id FROM notification");
        expect(others).toEqual([]);
        expect(links()).toEqual([{ monitor_id: first, notification_id: id }]);
    });

    test("a changed notification", async () => {
        const [first] = [await add({}), await add({})];
        const id = await save("addNotification", { name: "Before", type: "webhook" });
        const values = { name: "After", type: "webhook", applyExisting: true };
        const writes = `INSERT ON monitor_notification WHEN NEW.monitor_id > ${first}`;
        expect(await refusing(writes, "addNotification", values, id)).toEqual(failed);
        // Bug #424: the new name and the first link stay.
        expect(server.query("SELECT id, name FROM notification")).toEqual([{ id, name: "After" }]);
        expect(links()).toEqual([{ monitor_id: first, notification_id: id }]);
    });

    test("a proxy, which also becomes the default", async () => {
        const [first, second] = [await add({}), await add({})];
        const values = { protocol: "http", host: "proxy.test", port: 8080, auth: false, active: true, default: true };
        const original = await save("addProxy", values);
        const proxies = () => server.query('SELECT id, "default" AS chosen FROM proxy ORDER BY id');

        expect(await refusing("INSERT ON proxy", "addProxy", values, null)).toEqual(failed);
        // Bug #424: no proxy is the default any more.
        expect(proxies()).toEqual([{ id: original, chosen: 0 }]);

        await client.request("addProxy", values, original);
        const writes = `UPDATE ON monitor WHEN NEW.id = ${second}`;
        expect(await refusing(writes, "addProxy", { ...values, applyExisting: true }, null)).toEqual(failed);
        // Bug #424: the new proxy stays, and the first monitor uses it.
        const [, added] = proxies();
        expect(proxies()).toEqual([
            { id: original, chosen: 0 },
            { id: added?.id, chosen: 1 },
        ]);
        expect(server.query("SELECT id, proxy_id FROM monitor ORDER BY id")).toEqual([
            { id: first, proxy_id: added?.id },
            { id: second, proxy_id: null },
        ]);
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
        // Bug #427: the monitor has lost it.
        expect(used()).toBeNull();
        expect(await client.request(remove, id)).toMatchObject({ ok: true });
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
        expect(await refusing("UPDATE ON maintenance", "pauseMaintenance", id)).toEqual(failed);
        expect(await refusing("UPDATE ON maintenance", "editMaintenance", edit, { monitors: [] })).toEqual(failed);
        expect(await refusing("DELETE ON maintenance", "deleteMaintenance", id)).toEqual(failed);
        expect(await state()).toEqual(running);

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
    await checked(await add(values));
    expect([lookups, stored()]).toEqual([2, [[{ expiry: sqlTime(renewed), last_check: expect.any(String) }], []]]);
});
