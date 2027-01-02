import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import os from "node:os";
import { EDITABLE_FIELDS, READ_ONLY_FIELDS } from "@/server/monitor-fields";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";
import {
    accounts,
    createSocketHandlers,
    withFakeMonitorLifecycle,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

const { admin } = accounts;
const group = 1;
const child = 2;
const [linked, chosen] = [1, 2];

const payload = {
    type: "manual",
    name: "changed",
    interval: 60,
    retryInterval: 60,
    maxretries: 0,
    timeout: 48,
    maxredirects: 10,
    responseMaxLength: 1024,
    method: "GET",
    conditions: [],
    active: true,
    parent: null,
    accepted_statuscodes: ["200-299"],
    notificationIDList: { [chosen]: true },
};

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
/** Every start, restart or pause of a monitor. */
let runs: Array<number>;

async function stored() {
    return [
        await handlers.store.getAll("SELECT * FROM monitor ORDER BY id"),
        await handlers.store.getAll("SELECT * FROM monitor_notification ORDER BY id"),
    ];
}

const links = (monitorID: number) =>
    handlers.store.getCol("SELECT notification_id FROM monitor_notification WHERE monitor_id = ?", [monitorID]);

type Payload = Omit<typeof payload, "type"> & { type: string; id?: number };

const requests: Array<[string, Payload]> = [
    ["add", payload],
    // The group becomes another type, which releases its children.
    ["editMonitor", { ...payload, id: group }],
];

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { store, server } = handlers;
    await store.exec(
        `INSERT INTO monitor (id, name, type, user_id, parent)
         VALUES (${group}, 'group', 'group', ${admin.id}, NULL), (${child}, 'child', 'manual', ${admin.id}, ${group})`
    );
    await store.exec(
        `INSERT INTO notification (id, name, user_id, config)
         VALUES (${linked}, 'linked', ${admin.id}, '{}'), (${chosen}, 'chosen', ${admin.id}, '{}')`
    );
    await store.exec(`INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (${group}, ${linked})`);
    client = await handlers.connect();
    expect(await client.loginAs(admin)).toEqual({ ok: true });
    client.received.length = 0;
    runs = [];
    const run = async (_userID: number | null, monitorID: number) => {
        runs.push(monitorID);
    };
    monitorSocketHandler(
        client.socket,
        store,
        withFakeMonitorLifecycle(store, handlers.repositories, run),
        server,
        os.tmpdir()
    );
});

afterEach(() => handlers.dispose());

test("the read-only fields are those that getMonitor returns and an edit cannot change", async () => {
    await handlers.store.exec("UPDATE monitor SET conditions = 'unreadable' WHERE id = ?", [child]);
    const { monitor = {} } = await client.request("getMonitor", child);
    const editable = new Set([...EDITABLE_FIELDS, "notificationIDList"]);
    expect(
        Object.keys(monitor)
            .filter((name) => !editable.has(name))
            .sort()
    ).toEqual([...READ_ONLY_FIELDS].sort());
});

async function expectNothingChanged(event: string, monitor: Payload, msg: string, more: { msgi18n?: true } = {}) {
    const before = await stored();
    expect(await client.request(event, structuredClone(monitor))).toEqual({ ok: false, msg, ...more });
    expect(await stored()).toEqual(before);
    expect(runs).toEqual([]);
    expect(client.received.filter((message) => message.includes("updateMonitorIntoList"))).toEqual([]);
}

test.each(requests)("%s stores the monitor and its notifications together", async (event, monitor) => {
    expect(await client.request(event, structuredClone(monitor))).toMatchObject({ ok: true });
    const monitorID = event === "add" ? child + 1 : group;
    expect(await links(monitorID)).toEqual([chosen]);
    expect(runs).toEqual([monitorID]);
    expect(await handlers.store.getCell("SELECT parent FROM monitor WHERE id = ?", [child])).toBe(
        event === "add" ? group : null
    );
});

test.each(requests)("%s starts the monitor even if the client cannot be told", async (event, monitor) => {
    const send = spyOn(handlers.server, "sendUpdateMonitorIntoList").mockRejectedValue(new Error("not sent"));
    expect(await client.request(event, structuredClone(monitor))).toEqual({ ok: false, msg: "not sent" });
    send.mockRestore();
    expect(runs).toEqual([event === "add" ? child + 1 : group]);
});

test.each(requests)("%s stores nothing if a notification cannot be linked", async (event, monitor) => {
    await handlers.store.exec(
        `CREATE TRIGGER refuse_link BEFORE INSERT ON monitor_notification
         BEGIN SELECT RAISE(ABORT, 'link refused'); END`
    );
    await expectNothingChanged(event, monitor, "link refused");
});

test.each(requests)("%s stores nothing if a notification is deleted after the check", async (event, monitor) => {
    const { store } = handlers;
    const transact = spyOn(store, "transact").mockImplementationOnce(async (body, mode) => {
        await store.exec("DELETE FROM notification WHERE id = ?", [chosen]);
        return await store.transact(body, mode);
    });
    await expectNothingChanged(event, monitor, "notificationNotFound", { msgi18n: true });
    transact.mockRestore();
});

test.each(requests)("%s judges the Docker host as it is when the monitor is stored", async (event, monitor) => {
    const { store } = handlers;
    await store.exec(
        `INSERT INTO docker_host (id, user_id, name, docker_type, docker_daemon)
         VALUES (1, ${admin.id}, 'd', 'tcp', 'https://127.0.0.1:9')`
    );
    const transact = spyOn(store, "transact").mockImplementationOnce(async (body, mode) => {
        await store.exec("UPDATE docker_host SET docker_daemon = 'http://127.0.0.1:9'");
        return await store.transact(body, mode);
    });
    const docker = { ...monitor, type: "docker", docker_host: 1, docker_container: "web", ignoreTls: true };
    expect(await client.request(event, docker)).toMatchObject({ ok: true });
    transact.mockRestore();
    expect(await store.getAll("SELECT ignore_tls FROM monitor WHERE type = 'docker'")).toEqual([{ ignore_tls: 0 }]);
});

test.each(requests)("%s stores nothing while another program uses the database", async (event, monitor) => {
    const { store } = handlers;
    const file = String((await store.getRow("PRAGMA database_list"))?.file);
    const other = new Database(file);
    await store.exec("PRAGMA busy_timeout = 20");
    other.run("BEGIN IMMEDIATE");
    await expectNothingChanged(event, monitor, "Another program is using the database. Try again.");
    other.run("ROLLBACK");
    other.close();
    expect(await client.request(event, structuredClone(monitor))).toMatchObject({ ok: true });
});

test("an edit with an unsavable setting is refused, and the log has the error with its stack", async () => {
    const lines: Array<string> = [];
    const output = (["log", "info", "warn", "error"] as const).map((method) =>
        spyOn(console, method).mockImplementation((...parts: Array<unknown>) => {
            lines.push(parts.map((part) => (typeof part === "string" ? part : Bun.inspect(part))).join(" "));
        })
    );
    const monitor = { ...payload, id: group, accepted_statuscodes: [200] };
    const reply = await client.request("editMonitor", monitor).finally(() => {
        output.forEach((spy) => spy.mockRestore());
    });

    const msg = "Accepted status codes are not all strings";
    expect(reply).toEqual({ ok: false, msg });
    const logged = lines.join("\n");
    expect(logged).toContain(`error: ${msg}`);
    expect(logged).toContain("at checkJsonSettings");
    expect(logged).not.toContain("_tag");
});

test("an edit without a selection keeps the notifications, and an empty selection removes them", async () => {
    const { notificationIDList: _selection, ...unchanged } = payload;
    expect(await client.request("editMonitor", { ...unchanged, id: group })).toMatchObject({ ok: true });
    expect(await links(group)).toEqual([linked]);
    expect(await client.request("editMonitor", { ...unchanged, id: group, notificationIDList: {} })).toMatchObject({
        ok: true,
    });
    expect(await links(group)).toEqual([]);
});

test("a notification that is applied to all monitors is sent to every page with the monitors", async () => {
    const otherPage = await handlers.connect();
    expect(await otherPage.loginAs(admin)).toEqual({ ok: true });
    for (const applyExisting of [false, true]) {
        otherPage.received.length = 0;
        const notification = { name: "applied", type: "webhook", applyExisting };
        expect(await client.request("addNotification", notification, null)).toMatchObject({ ok: true });
        const lists = otherPage.received.filter((message) => message.includes('"monitorList"'));
        expect(lists).toHaveLength(applyExisting ? 1 : 0);
    }
    const { args } = JSON.parse(otherPage.received.find((message) => message.includes('"monitorList"')) ?? "{}");
    const applied = await handlers.store.getCell("SELECT MAX(id) FROM notification");
    expect(args[0][child].notificationIDList).toEqual({ [Number(applied)]: true });
});
