import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import os from "node:os";
import * as Effect from "effect/Effect";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { MonitorRepository } from "@/server/repositories/monitors";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";
import { tagSocketHandler } from "@/server/socket-handlers/tag-socket-handler";
import { SQLiteStore } from "@/server/sqlite-store";
import {
    accounts,
    createSocketHandlers,
    fakeMonitorLifecycle,
    interruptions,
} from "@/../test/backend-test/socket-handler-harness";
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
/** Runs while a monitor starts or pauses. */
let onRun: () => Promise<void>;

const monitors = () => handlers.store.getAll("SELECT id, name, user_id FROM monitor ORDER BY id");

const updates = ({ received }: Client, event: string) => received.filter((message) => message.includes(`"${event}"`));

/** The names of the tags in each monitor update that a client got. */
const updatedTags = (tab: Client) =>
    updates(tab, "updateMonitorIntoList").map((message) => {
        const { args }: { args: [Record<string, { tags: Array<{ name: string }> }>] } = JSON.parse(message);
        return Object.entries(args[0]).map(([id, { tags }]) => [Number(id), tags.map(({ name }) => name)]);
    });

/** Runs `action` once, right after a request has asked the repository of the monitors this. */
async function afterMonitorRead(method: "check" | "findType", action: () => Promise<object>) {
    const monitorRepository = await handlers.repositories.runPromise(MonitorRepository);
    const interrupted = Effect.promise(action);
    if (method === "check") {
        const { check } = monitorRepository;
        return spyOn(monitorRepository, method).mockImplementationOnce((...args) =>
            Effect.tap(check(...args), () => interrupted)
        );
    }
    const { findType } = monitorRepository;
    return spyOn(monitorRepository, method).mockImplementationOnce((...args) =>
        Effect.tap(findType(...args), () => interrupted)
    );
}

/** Runs `action` once, right after a request wrote its change with the given method. */
function afterWrite(method: "exec" | "transact", action: () => Promise<object>) {
    const { store } = handlers;
    if (method === "exec") {
        return spyOn(store, "exec").mockImplementationOnce(async (sql, params) => {
            await SQLiteStore.prototype.exec.call(store, sql, params);
            await action();
        });
    }
    return spyOn(store, "transact").mockImplementationOnce(async (body, signal) => {
        const result = await store.transact(body, signal);
        await action();
        return result;
    });
}

/** Runs `action` once, right after a request has used the stored maintenance this way. */
async function afterMaintenance(method: "ownsMonitor" | "find" | "pause" | "delete", action: () => Promise<object>) {
    const maintenances = await handlers.repositories.runPromise(MaintenanceRepository);
    const interrupted = Effect.promise(action);
    if (method === "find") {
        return spyOn(maintenances, method).mockImplementationOnce((id) =>
            Effect.tap(maintenances.find(id), () => interrupted)
        );
    }
    if (method === "ownsMonitor") {
        return spyOn(maintenances, method).mockImplementationOnce((id, userID) =>
            Effect.tap(maintenances.ownsMonitor(id, userID), () => interrupted)
        );
    }
    return spyOn(maintenances, method).mockImplementationOnce((id, userID) =>
        Effect.tap(maintenances[method](id, userID), () => interrupted)
    );
}

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { store, server, settings } = handlers;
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
    onRun = async () => {};
    const start = async (userID: number | null, monitorID: number) => {
        started.push([userID, monitorID]);
        await onRun();
    };
    const monitors = fakeMonitorLifecycle(store, start);
    monitorSocketHandler(client.socket, store, handlers.repositories, server, settings, os.tmpdir(), {
        ...monitors,
        change: async (userID, monitorID, work) => {
            await onQueued();
            return await monitors.change(userID, monitorID, work);
        },
    });
    tagSocketHandler(client.socket, handlers.repositories, server);
    maintenanceSocketHandler(client.socket, handlers.repositories, server);
});

afterEach(() => handlers.dispose());

describe.each(interruptions)("after %s", (_name, interrupt) => {
    test("a new monitor belongs to the account that added it", async () => {
        const read = await afterMonitorRead("check", () => interrupt(client));
        const reply = await client.request("add", structuredClone(payload));
        expect(read).toHaveBeenCalled();
        read.mockRestore();
        expect(client.socket.userID).not.toBe(admin.id);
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
        const read = await afterMonitorRead("findType", () => interrupt(client));
        const reply = await client.request("deleteMonitor", adminMonitor, false);
        expect(read).toHaveBeenCalled();
        read.mockRestore();
        expect(client.socket.userID).not.toBe(admin.id);
        expect(reply).toMatchObject({ ok: true });
        expect(await monitors()).toEqual([{ id: otherMonitor, name: other.username, user_id: other.id }]);
        expect(updates(adminTab, "deleteMonitorFromList")).toHaveLength(1);
        expect(updates(otherTab, "deleteMonitorFromList")).toEqual([]);
    });

    test("a new maintenance belongs to the account that added it", async () => {
        const read = await afterMaintenance("ownsMonitor", () => interrupt(client));
        const relations = { monitors: [{ id: adminMonitor }] };
        const reply = await client.request("addMaintenance", structuredClone(maintenance), relations);
        read.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        expect(await handlers.store.getAll("SELECT title, user_id FROM maintenance")).toEqual([
            { title: "changed", user_id: admin.id },
        ]);
        expect(updates(adminTab, "maintenanceList").at(-1)).toContain("changed");
        expect(updates(otherTab, "maintenanceList").join("")).not.toContain("changed");
    });

    test("an edited maintenance is sent to the account that edited it", async () => {
        const { maintenanceID } = await client.request("addMaintenance", structuredClone(maintenance), null);
        adminTab.received.length = 0;
        const read = await afterMaintenance("ownsMonitor", () => interrupt(client));
        const edited = { ...structuredClone(maintenance), id: maintenanceID, title: "edited" };
        const reply = await client.request("editMaintenance", edited, { monitors: [{ id: adminMonitor }] });
        read.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        expect(updates(adminTab, "maintenanceList").at(-1)).toContain("edited");
    });
});

describe.each(interruptions)("after %s", (_name, interrupt) => {
    test.each(["resumeMonitor", "pauseMonitor"])("%s sends the monitor to the account that sent it", async (event) => {
        onRun = async () => {
            await interrupt(client);
        };
        expect(await client.request(event, adminMonitor)).toMatchObject({ ok: true });
        expect(started).toEqual([[admin.id, adminMonitor]]);
        expect(updates(adminTab, "updateMonitorIntoList")).toHaveLength(1);
        expect(updates(otherTab, "updateMonitorIntoList")).toEqual([]);
    });

    test.each([
        ["addMonitorTag", "transact", ["old", "new"]],
        ["editMonitorTag", "transact", ["new"]],
        ["deleteMonitorTag", "transact", []],
    ] as const)("%s sends the monitor to the account that sent it", async (event, method, tags) => {
        const { store } = handlers;
        await store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'tag', '#000000')");
        await store.exec("INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (1, ?, 'old')", [adminMonitor]);
        const written = afterWrite(method, () => interrupt(client));
        const reply = await client.request(event, 1, adminMonitor, event === "deleteMonitorTag" ? "old" : "new");
        expect(written).toHaveBeenCalled();
        written.mockRestore();
        expect(client.socket.userID).not.toBe(admin.id);
        expect(reply).toMatchObject({ ok: true });
        expect(await store.getCol("SELECT value FROM monitor_tag ORDER BY id")).toEqual([...tags]);
        expect(updates(adminTab, "updateMonitorIntoList")).toHaveLength(1);
        expect(updates(otherTab, "updateMonitorIntoList")).toEqual([]);
    });

    // A pause or delete is interrupted only after its write. `maintenance-transaction.test.ts` covers the time before.
    test.each([
        ["pauseMaintenance", "pause"],
        ["resumeMaintenance", "find"],
        ["deleteMaintenance", "delete"],
    ] as const)("%s sends the maintenances to the account that sent it", async (event, method) => {
        const { maintenanceID } = await client.request("addMaintenance", structuredClone(maintenance), null);
        let before = 0;
        const action = async () => {
            const reply = await interrupt(client);
            before = updates(adminTab, "maintenanceList").length;
            otherTab.received.length = 0;
            return reply;
        };
        const hook = await afterMaintenance(method, action);
        const reply = await client.request(event, maintenanceID);
        expect(hook).toHaveBeenCalled();
        hook.mockRestore();
        expect(reply).toMatchObject({ ok: true });
        expect(updates(adminTab, "maintenanceList")).toHaveLength(before + 1);
        expect(updates(otherTab, "maintenanceList")).toEqual([]);
    });
});

test("an edit of a missing monitor gets the same answer as one of another account", async () => {
    for (const id of [otherMonitor, 999]) {
        expect(await client.request("editMonitor", { ...structuredClone(payload), id })).toEqual({
            ok: false,
            msg: "You do not own this monitor.",
        });
    }
    expect(started).toEqual([]);
});

test.each(["editMonitorTag", "deleteMonitorTag"])("%s refuses a tag that the monitor does not have", async (event) => {
    const { store } = handlers;
    await store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'tag', '#000000')");
    for (const tag of [1, 999]) {
        const reply = await client.request(event, tag, adminMonitor, "value");
        expect(reply).toEqual({ ok: false, msg: "The monitor does not have this tag." });
    }
    // The account that asked still shows the tag, so its list is corrected.
    expect(updates(adminTab, "updateMonitorIntoList")).toHaveLength(2);
    expect(updates(otherTab, "updateMonitorIntoList")).toEqual([]);
});

test("a tag without a value can be removed from a monitor", async () => {
    const { store } = handlers;
    await store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'tag', '#000000')");
    await store.exec("INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (1, ?, NULL)", [adminMonitor]);
    expect(await client.request("deleteMonitorTag", 1, adminMonitor, null)).toMatchObject({ ok: true });
    expect(await store.getAll("SELECT * FROM monitor_tag")).toEqual([]);
});

test("a changed or deleted tag reaches the lists of all accounts whose monitors have it", async () => {
    const { store } = handlers;
    await store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'used', '#000000'), (2, 'unused', '#000000')");
    // One monitor has the tag twice, one has no account.
    await store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (3, 'nobody', NULL, 'manual')");
    await store.exec(
        "INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (1, ?, 'one'), (1, ?, 'two'), (1, ?, ''), (1, 3, '')",
        [adminMonitor, adminMonitor, otherMonitor]
    );
    const tabs = [
        [adminTab, adminMonitor, 2],
        [otherTab, otherMonitor, 1],
    ] as const;

    expect(await client.request("editTag", { id: 2, name: "changed", color: "#ffffff" })).toMatchObject({ ok: true });
    expect(await client.request("deleteTag", 2)).toMatchObject({ ok: true });
    expect(await client.request("editTag", { id: 999, name: "missing", color: "#ffffff" })).toMatchObject({
        ok: false,
    });
    for (const [tab] of tabs) {
        expect(updatedTags(tab)).toEqual([]);
    }

    expect(await client.request("editTag", { id: 1, name: "new", color: "#ffffff" })).toMatchObject({ ok: true });
    for (const [tab, monitor, uses] of tabs) {
        expect(updatedTags(tab)).toEqual([[[monitor, Array(uses).fill("new")]]]);
    }

    expect(await client.request("deleteTag", 1)).toMatchObject({ ok: true });
    for (const [tab, monitor] of tabs) {
        expect(updatedTags(tab).slice(1)).toEqual([[[monitor, []]]]);
    }
});

describe("a stored change of a tag succeeds although a list cannot be sent", () => {
    const secret = "text of the error";
    let logged: Array<string>;

    beforeEach(async () => {
        const { store, server } = handlers;
        await store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'old', '#000000'), (2, 'other', '#000000')");
        await store.exec("INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (1, ?, 'one'), (1, ?, 'one')", [
            adminMonitor,
            otherMonitor,
        ]);
        spyOn(server, "getMonitorJSONList").mockImplementationOnce(async () => {
            throw new Error(secret);
        });
        logged = [];
        for (const method of ["log", "info", "warn", "error"] as const) {
            spyOn(console, method).mockImplementation((...parts: Array<unknown>) => {
                logged.push(Bun.inspect(parts));
            });
        }
    });

    afterEach(() => {
        mock.restore();
    });

    function expectOneFailureLogged() {
        const failures = logged.filter((line) => line.includes("Could not send monitors after a change of their tags"));
        expect(failures).toHaveLength(1);
        expect(logged.join("\n")).not.toContain(secret);
    }

    test.each([
        { event: "editTag", arg: { id: 1, name: "new", color: "#ffffff" }, tags: ["new"] },
        { event: "deleteTag", arg: 1, tags: [] },
    ])("$event, and the other account still gets its list", async ({ event, arg, tags }) => {
        expect(await client.request(event, arg)).toMatchObject({ ok: true });
        expect(updatedTags(adminTab)).toEqual([]);
        expect(updatedTags(otherTab)).toEqual([[[otherMonitor, Array.from(tags)]]]);
        expectOneFailureLogged();
    });

    const uses = [
        ["addMonitorTag", [2, adminMonitor, "two"], ["1 one", "2 two"]],
        ["editMonitorTag", [1, adminMonitor, "two"], ["1 two"]],
        ["deleteMonitorTag", [1, adminMonitor, "one"], []],
    ] as const;
    test.each(uses)("%s", async (event, args, stored) => {
        expect(await client.request(event, ...args)).toMatchObject({ ok: true });
        const rows = await handlers.store.getAll(
            "SELECT tag_id || ' ' || value AS tag FROM monitor_tag WHERE monitor_id = ? ORDER BY id",
            [adminMonitor]
        );
        expect(rows).toEqual(stored.map((tag) => ({ tag })));
        expectOneFailureLogged();
    });

    test("a refused change keeps its own message", async () => {
        const reply = await client.request("deleteMonitorTag", 2, adminMonitor, "two");
        expect(reply).toEqual({ ok: false, msg: "The monitor does not have this tag." });
        expectOneFailureLogged();
    });
});

test("deleteTag refuses a tag that does not exist", async () => {
    await handlers.store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'tag', '#000000')");
    expect(await client.request("deleteTag", 1)).toMatchObject({ ok: true });
    expect(await client.request("deleteTag", 1)).toEqual({ ok: false, msg: "tagNotFound", msgi18n: true });
});

test("a monitor of another account is not deleted, and the reply says so", async () => {
    for (const id of [otherMonitor, 999]) {
        expect(await client.request("deleteMonitor", id, false)).toEqual({
            ok: false,
            msg: "You do not own this monitor.",
        });
    }
    expect(await monitors()).toHaveLength(2);
    // The account that asked may still show the monitor, so its list is corrected.
    expect(updates(adminTab, "deleteMonitorFromList")).toHaveLength(2);
    expect(updates(otherTab, "deleteMonitorFromList")).toEqual([]);
});

test("a monitor is refused if there is no user ID", async () => {
    let reads = 0;
    // The handler reads no user ID, but the login check that follows still sees one.
    Object.defineProperty(client.socket, "userID", { get: () => (reads++ === 0 ? null : admin.id) });
    const reply = await client.request("add", structuredClone(payload));
    expect(reply).toEqual({ ok: false, msg: "You are not logged in." });
    expect(await monitors()).toHaveLength(2);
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
    expect(reply).toEqual({ ok: false, msg: "You do not own this monitor." });
    expect(await monitors()).toContainEqual({ id: otherMonitor, name: other.username, user_id: other.id });
});
