import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { certificate, makeCertificates } from "@/../test/certificates";
import { checksOf } from "@/../test/monitor-checks";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { DOWN } from "@/constants";
import DomainExpiry from "@/server/domain-expiry";
import Monitor from "@/server/model/monitor";
import { areGroupsActive, readMonitorTree } from "@/server/monitor-tree";
import { Notification } from "@/server/notification";

const group = 1;
const child = 2;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let monitor: Monitor;
let sent: Array<string>;
let restore: Array<{ mockRestore: () => void }>;

const pauseGroup = () => handlers.store.exec("UPDATE monitor SET active = 0 WHERE id = ?", [group]);
const beats = () => handlers.store.getCol("SELECT status FROM heartbeat WHERE monitor_id = ?", [child]);

type Heartbeats = typeof handlers.heartbeatData;

/** Runs one check that ends as down, with a change of the group at one of its steps. */
async function check(changed: Partial<Pick<Heartbeats, "commitWrite" | "runOperation">> = {}) {
    const { heartbeatData, server } = handlers;
    const steps: Pick<Heartbeats, "commitWrite" | "latest" | "runOperation" | "stats" | "store"> = {
        store: heartbeatData.store,
        latest: (id) => heartbeatData.latest(id),
        stats: (id) => heartbeatData.stats(id),
        runOperation: (id, operation) => heartbeatData.runOperation(id, operation),
        commitWrite: (model) => heartbeatData.commitWrite(model),
        ...changed,
    };
    await checksOf(monitor, { io: server.io, server, heartbeatData: steps })();
}

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { store } = handlers;
    await store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (?, 'group', 1, 'group')", [group]);
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, type, manual_status, parent, interval, domain_expiry_notification)
         VALUES (?, 'child', 1, 'manual', ?, ?, 60, 0)`,
        [child, DOWN, group]
    );
    await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'hook', 1, '{}')");
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 1)", [child]);
    monitor = Object.assign(new Monitor(), await store.load("monitor", child));
    sent = [];
    restore = [
        spyOn(Notification, "send").mockImplementation(async (_registry: unknown, _config: unknown, msg: string) => {
            sent.push(msg);
            return "sent";
        }),
    ];
});

afterEach(async () => {
    for (const spy of restore) {
        spy.mockRestore();
    }
    await handlers.dispose();
});

test("a check below a running group stores its result and alerts", async () => {
    await check();
    expect(await beats()).toEqual([DOWN]);
    expect(sent).toEqual([expect.stringContaining("[child] [🔴 Down]")]);
});

test("a pause just before the result is stored drops it", async () => {
    const { heartbeatData } = handlers;
    await check({
        runOperation: async (id, operation) => {
            await pauseGroup();
            return heartbeatData.runOperation(id, operation);
        },
    });
    expect(await beats()).toEqual([]);
    expect(sent).toEqual([]);
});

test("a pause between storing the result and alerting sends no alert", async () => {
    const { heartbeatData } = handlers;
    await check({
        commitWrite: async (model) => {
            await heartbeatData.commitWrite(model);
            await pauseGroup();
        },
    });
    expect(await beats()).toEqual([DOWN]);
    expect(sent).toEqual([]);
});

test("a pause during the first of several notices does not stop the others", async () => {
    const { store } = handlers;
    await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (2, 'second', 1, '{}')");
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 2)", [child]);
    restore.push(
        spyOn(Notification, "send").mockImplementation(async (_registry: unknown, _config: unknown, msg: string) => {
            await pauseGroup();
            sent.push(msg);
            return "sent";
        })
    );
    await check();
    expect(sent).toHaveLength(2);
});

test("a pause during the domain lookup sends no expiry notice", async () => {
    monitor.domainExpiryNotification = 1;
    const notices = spyOn(DomainExpiry, "sendNotifications").mockResolvedValue();
    const support = { domain: "example.com", tld: "com" };
    const lookup = spyOn(DomainExpiry, "checkExpiry").mockResolvedValue("2027-01-01 00:00:00");
    restore.push(notices, lookup, spyOn(DomainExpiry, "checkSupport").mockResolvedValue(support));
    await check();
    expect(notices).toHaveBeenCalledTimes(1);

    lookup.mockImplementation(async () => {
        await pauseGroup();
        return "2027-01-01 00:00:00";
    });
    await check();
    expect(notices).toHaveBeenCalledTimes(1);
});

test("a certificate notice is sent only while the group runs", async () => {
    const { store } = handlers;
    const certificates = makeCertificates(store, async (_settings, text) => {
        sent.push(text);
    });
    const seen = { id: child, name: "child", getIgnoreTls: () => false, isEnabledExpiryNotification: () => true };
    try {
        await certificates.observe(seen, { certInfo: certificate({ daysRemaining: 14 }) });
        expect(sent).toEqual([expect.stringContaining("certificate shop.test will expire in 14 days")]);
        await pauseGroup();
        await certificates.observe(seen, { certInfo: certificate({ daysRemaining: 7 }) });
        expect(sent).toHaveLength(1);
        // It was not recorded as sent, so it is still due after the group resumes.
        expect(await store.getCol("SELECT days FROM notification_sent_history")).toEqual([14]);
    } finally {
        await certificates.dispose();
    }
});

test.each([
    ["nothing", [], true],
    ["the group above", [11], false],
    ["the group at the top", [10], false],
    ["the monitor itself", [12], true],
    ["a group next to it", [13], true],
])("with %s paused, the groups above a monitor are active: %p", async (_name, paused, expected) => {
    const { store } = handlers;
    const parents = [
        [10, null],
        [11, 10],
        [12, 11],
        [13, 10],
    ];
    for (const [id, parent] of parents) {
        await store.exec("INSERT INTO monitor (id, name, user_id, type, parent) VALUES (?, 'm', 1, 'group', ?)", [
            id,
            parent,
        ]);
    }
    for (const id of paused) {
        await store.exec("UPDATE monitor SET active = 0 WHERE id = ?", [id]);
    }
    expect(await areGroupsActive(store, 12)).toBe(expected);
});

test("a monitor in a stored loop has no group, and one below the loop has only the first", async () => {
    const { store } = handlers;
    for (const id of [10, 11, 12]) {
        await store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (?, 'm', 1, 'group')", [id]);
    }
    await store.exec(
        "UPDATE monitor SET parent = CASE id WHEN 10 THEN 11 ELSE 10 END, active = id <> 11 WHERE id >= 10"
    );
    expect(await Promise.all([10, 11, 12].map((id) => areGroupsActive(store, id)))).toEqual([true, true, true]);
    await store.exec("UPDATE monitor SET active = 0 WHERE id = 10");
    expect(await Promise.all([10, 11, 12].map((id) => areGroupsActive(store, id)))).toEqual([true, true, false]);
});

test("the tree ends at a stored loop", async () => {
    const { store } = handlers;
    // 10 and 11 are in a loop, 12 is below it, and 13 below 12.
    const parents = [
        [10, null],
        [11, 10],
        [12, 10],
        [13, 12],
    ];
    for (const [id, parent] of parents) {
        await store.exec("INSERT INTO monitor (id, name, user_id, type, parent) VALUES (?, ?, 1, 'group', ?)", [
            id,
            `m${id}`,
            parent,
        ]);
    }
    await store.exec("UPDATE monitor SET parent = 11 WHERE id = 10");
    const tree = await readMonitorTree(store);
    const read = (id: number) => [tree.isInLoop(id), tree.groupNames(id), tree.descendantIDs(id)];
    expect(read(10)).toEqual([true, [], [12, 13]]);
    expect(read(11)).toEqual([true, [], []]);
    expect(read(12)).toEqual([false, ["m10"], [13]]);
    expect(read(13)).toEqual([false, ["m10", "m12"], []]);
});
