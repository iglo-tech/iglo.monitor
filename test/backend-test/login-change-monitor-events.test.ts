import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import os from "node:os";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";
import { SQLiteStore } from "@/server/sqlite-store";
import { accounts, createSocketHandlers, interruptions } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

const { admin, other } = accounts;
const adminMonitor = 1;
const otherMonitor = 2;
const notification = 1;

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
    notificationIDList: { [notification]: true },
};
const maintenance = {
    title: "changed",
    description: "",
    strategy: "manual",
    active: true,
    dateRange: [],
    timeRange: [
        { hours: 2, minutes: 0 },
        { hours: 3, minutes: 0 },
    ],
    weekdays: [],
    daysOfMonth: [],
    intervalDay: 1,
};

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
/** Another client of each account, which gets the updates of that account. */
let adminTab: Client;
let otherTab: Client;
let started: Array<[userID: number | null, monitorID: number]>;
/** Runs while an edit waits for another operation on the same monitor. */
let onQueued: () => Promise<void>;

const monitors = () => handlers.store.getAll("SELECT id, name, user_id FROM monitor ORDER BY id");

const updates = ({ received }: Client, event: string) => received.filter((message) => message.includes(`"${event}"`));

/** Runs `action` once, right after the owner of a referenced row was checked. */
function afterReferenceCheck(action: () => Promise<object>) {
    const { store } = handlers;
    let done = false;
    return spyOn(store, "getCell").mockImplementation(async (sql, params) => {
        const result: unknown = await SQLiteStore.prototype.getCell.call(store, sql, params);
        if (!done && sql.includes("AS target")) {
            done = true;
            await action();
        }
        return result;
    });
}

/** Runs `action` once, right after the monitor of a request was read. */
function afterMonitorRead(action: () => Promise<object>) {
    const { store } = handlers;
    return spyOn(store, "findOne").mockImplementationOnce(async (...args) => {
        const row = await store.findOne(...args);
        await action();
        return row;
    });
}

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { store, server, settings, heartbeatData } = handlers;
    for (const [id, { id: owner, username }] of [
        [adminMonitor, admin],
        [otherMonitor, other],
    ] as const) {
        await store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (?, ?, ?, 'manual')", [
            id,
            username,
            owner,
        ]);
    }
    await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (?, 'mail', ?, '{}')", [
        notification,
        admin.id,
    ]);

    client = await handlers.connect();
    adminTab = await handlers.connect();
    otherTab = await handlers.connect();
    for (const [tab, account] of [
        [client, admin],
        [adminTab, admin],
        [otherTab, other],
    ] as const) {
        expect(await tab.loginAs(account)).toEqual({ ok: true });
    }
    adminTab.received.length = 0;
    otherTab.received.length = 0;

    started = [];
    onQueued = async () => {};
    const start = async (userID: number | null, monitorID: number) => {
        started.push([userID, monitorID]);
    };
    monitorSocketHandler(
        client.socket,
        store,
        server,
        settings,
        heartbeatData,
        os.tmpdir(),
        async (_monitorID, operation) => {
            await onQueued();
            await operation();
        },
        start,
        start,
        async () => {}
    );
    maintenanceSocketHandler(client.socket, store, server);
});

afterEach(() => handlers.dispose());

describe.each(interruptions)("after %s", (_name, interrupt) => {
    test("a new monitor belongs to the account that added it", async () => {
        const read = afterReferenceCheck(() => interrupt(client));
        const reply = await client.request("add", structuredClone(payload));
        read.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        expect(await monitors()).toContainEqual({ id: 3, name: "changed", user_id: admin.id });
        expect(started).toEqual([[admin.id, 3]]);
        expect(updates(adminTab, "updateMonitorIntoList")).toHaveLength(1);
        expect(updates(otherTab, "updateMonitorIntoList")).toEqual([]);
    });

    test("an edit finishes for the account that sent it", async () => {
        onQueued = async () => {
            await interrupt(client);
        };
        const reply = await client.request("editMonitor", { ...structuredClone(payload), id: adminMonitor });
        expect(reply).toMatchObject({ ok: true });
        expect(await monitors()).toContainEqual({ id: adminMonitor, name: "changed", user_id: admin.id });
        expect(started).toEqual([[admin.id, adminMonitor]]);
        expect(updates(adminTab, "updateMonitorIntoList")).toHaveLength(1);
        expect(updates(otherTab, "updateMonitorIntoList")).toEqual([]);
    });

    test("a deletion finishes for the account that sent it", async () => {
        const read = afterMonitorRead(() => interrupt(client));
        const reply = await client.request("deleteMonitor", adminMonitor, false);
        read.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        expect(await monitors()).toEqual([{ id: otherMonitor, name: other.username, user_id: other.id }]);
        expect(updates(adminTab, "deleteMonitorFromList")).toHaveLength(1);
        expect(updates(otherTab, "deleteMonitorFromList")).toEqual([]);
    });

    test("a new maintenance belongs to the account that added it", async () => {
        const read = afterMonitorRead(() => interrupt(client));
        const relations = { monitors: [{ id: adminMonitor }] };
        const reply = await client.request("addMaintenance", structuredClone(maintenance), relations);
        read.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        expect(await handlers.store.getAll("SELECT title, user_id FROM maintenance")).toEqual([
            { title: "changed", user_id: admin.id },
        ]);
        await Bun.sleep(0);
        expect(updates(adminTab, "maintenanceList").at(-1)).toContain("changed");
        expect(updates(otherTab, "maintenanceList").join("")).not.toContain("changed");
    });

    test("an edited maintenance is sent to the account that edited it", async () => {
        const { maintenanceID } = await client.request("addMaintenance", structuredClone(maintenance), null);
        adminTab.received.length = 0;
        const read = afterMonitorRead(() => interrupt(client));
        const edited = { ...structuredClone(maintenance), id: maintenanceID, title: "edited" };
        const reply = await client.request("editMaintenance", edited, { monitors: [{ id: adminMonitor }] });
        read.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        await Bun.sleep(0);
        expect(updates(adminTab, "maintenanceList").at(-1)).toContain("edited");
    });
});

test("an edit is refused if the client logs in to the owner of the monitor only later", async () => {
    onQueued = async () => {
        await client.loginAs(other);
    };
    const reply = await client.request("editMonitor", {
        ...structuredClone(payload),
        id: otherMonitor,
        notificationIDList: {},
    });
    expect(reply).toEqual({ ok: false, msg: "Permission denied." });
    expect(await monitors()).toContainEqual({ id: otherMonitor, name: other.username, user_id: other.id });
});
