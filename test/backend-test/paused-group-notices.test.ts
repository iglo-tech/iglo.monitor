import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { makeAlerts } from "@/../test/alerts";
import { certificate, makeCertificates } from "@/../test/certificates";
import { answerPush, checksOf } from "@/../test/monitor-checks";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { DOWN, PENDING, UP } from "@/constants";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import DomainExpiry from "@/server/domain-expiry";
import Monitor from "@/server/model/monitor";
import { observeUntil } from "@/server/certificate-observer";
import { areGroupsActive, readMonitorTree } from "@/server/monitor-tree";
import { Notification } from "@/server/notification";
import { Heartbeats } from "@/server/services/heartbeats";

const group = 1;
const child = 2;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let monitor: Monitor;
let sent: Array<string>;
let restore: Array<{ mockRestore: () => void }>;

const pauseGroup = () => handlers.store.exec("UPDATE monitor SET active = 0 WHERE id = ?", [group]);
const beats = () => handlers.store.getCol("SELECT status FROM heartbeat WHERE monitor_id = ?", [child]);

/** Runs one check that ends as down, with a change of the group at one of its steps. */
async function check(changed: Partial<Parameters<typeof checksOf>[1]> = {}) {
    const { heartbeats, server } = handlers;
    await checksOf(monitor, { server, heartbeats, ...changed })();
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
    const open = await Effect.runPromise(Effect.provide(DatabaseMaintenance, DatabaseMaintenance.layer));
    await check({ gate: { ...open, run: (work) => Effect.andThen(Effect.promise(pauseGroup), open.run(work)) } });
    expect(await beats()).toEqual([]);
    expect(sent).toEqual([]);
});

test("a pause between storing the result and alerting sends no alert", async () => {
    const alerts = makeAlerts(handlers.store);
    await check({
        alerts: {
            ...alerts,
            send: async (alert) => {
                await pauseGroup();
                await alerts.send(alert);
            },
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

test("a monitor below a paused group looks again after its interval", async () => {
    const { heartbeats, server } = handlers;
    await pauseGroup();
    expect(await checksOf(monitor, { server, heartbeats })()).toBe(60_000);
    expect(await beats()).toEqual([]);
});

test("a push monitor gets a full interval for its next push when its group runs again", async () => {
    const { heartbeats, server, store } = handlers;
    const lastPush = new Date(Date.now() - 300_000).toISOString().replace("T", " ").replace("Z", "");
    await store.exec("INSERT INTO heartbeat (monitor_id, status, time, msg) VALUES (?, ?, ?, 'OK')", [
        child,
        UP,
        lastPush,
    ]);
    monitor.type = "push";
    const checkAgain = checksOf(monitor, { server, heartbeats });
    await pauseGroup();
    await checkAgain();
    await store.exec("UPDATE monitor SET active = 1 WHERE id = ?", [group]);
    expect(await checkAgain()).toBe(60_000);
    expect(await beats()).toEqual([UP]);
    expect(sent).toEqual([]);
    await checkAgain();
    expect(await beats()).toEqual([UP, DOWN]);
    expect(sent).toHaveLength(1);
});

test("a monitor that is stopped while its check begins does not ask its target", async () => {
    let isStopped = false;
    const asking = spyOn(handlers.server, "getMonitorType");
    const reading = spyOn(Monitor, "isUnderMaintenance").mockImplementation(async () => {
        isStopped = true;
        return false;
    });
    restore.push(asking, reading);
    await check({ isStopped: () => isStopped });
    expect(reading).toHaveBeenCalledTimes(1);
    expect(asking).not.toHaveBeenCalled();
    expect(await beats()).toEqual([]);
});

/** Runs a check that is stopped as soon as its result is stored. */
async function checkStoppedAfterStoring() {
    // The first transaction of a check stores its result.
    const saving = spyOn(handlers.store, "transact");
    restore.push(saving);
    await check({
        isStopped: () =>
            saving.mock.results.length > 0 && Bun.peek.status(saving.mock.results[0].value) === "fulfilled",
    });
    saving.mockRestore();
}

test("a stop right after a new status is stored does not drop its alert", async () => {
    await checkStoppedAfterStoring();
    expect(await beats()).toEqual([DOWN]);
    expect(sent).toEqual([expect.stringContaining("[child] [🔴 Down]")]);
});

test("a stop right after storing leaves out a repeated alert, which stays due", async () => {
    const { store } = handlers;
    await store.exec("UPDATE notification SET config = ?", [JSON.stringify({ resendInterval: 1 })]);
    await store.exec(
        "INSERT INTO heartbeat (monitor_id, status, time, important) VALUES (?, ?, '2026-01-01 00:00:00.000', 1)",
        [child, DOWN]
    );
    await checkStoppedAfterStoring();
    expect(await beats()).toEqual([DOWN, DOWN]);
    expect(sent).toEqual([]);
    await check();
    expect(sent).toHaveLength(1);
});

test("a monitor that stays down alerts once, and once when it is up again", async () => {
    const { heartbeats, server } = handlers;
    const checkAgain = checksOf(monitor, { server, heartbeats });
    const alertsAfter = async (status: number) => {
        sent = [];
        monitor.manual_status = status;
        await checkAgain();
        return sent.length;
    };
    const alerts = [];
    for (const status of [UP, DOWN, DOWN, DOWN, UP, UP]) {
        alerts.push(await alertsAfter(status));
    }
    expect(alerts).toEqual([0, 1, 0, 0, 1, 0]);
});

test("a push that waits for its turn is refused if its group is paused meanwhile", async () => {
    const { heartbeats, server, store } = handlers;
    await store.exec("UPDATE monitor SET type = 'push', push_token = 'token' WHERE id = ?", [child]);
    const turn = Promise.withResolvers<void>();
    const earlier = heartbeats.runtime.runPromise(
        Heartbeats.use(({ exclusively }) => exclusively(child, () => Effect.promise(() => turn.promise)))
    );
    const reading = spyOn(store, "getAll");
    restore.push(reading);
    const push = answerPush(new Request("http://localhost/api/push/token?status=down"), { server, heartbeats });
    // The push looks for its monitor and the groups above it, and then waits for the turn.
    while (reading.mock.calls.length < 2) {
        await Bun.sleep(5);
    }
    await Bun.sleep(50);
    await pauseGroup();
    turn.resolve();
    await earlier;
    const response = await push;
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ ok: false, msg: "Monitor not found or not active." });
    expect(await beats()).toEqual([]);
    expect(sent).toEqual([]);
});

test("the first check after a start goes on with the retries that are used", async () => {
    const { server, store } = handlers;
    monitor.maxretries = 2;
    const refused = { check: () => Promise.reject(new Error("refused")) };
    restore.push(spyOn(server, "getMonitorType").mockResolvedValue(refused));
    await store.exec("INSERT INTO heartbeat (monitor_id, status, time, retries) VALUES (?, ?, '2026-01-01', 2)", [
        child,
        PENDING,
    ]);
    await check();
    expect(await store.getAll("SELECT status, retries FROM heartbeat ORDER BY id")).toEqual([
        { status: PENDING, retries: 2 },
        { status: DOWN, retries: 3 },
    ]);
    expect(sent).toHaveLength(1);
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

/** A monitor that is stopped by `stop.abort()`, as a pause, an edit or a delete does. */
const stopped = () => {
    const stop = new AbortController();
    return { stop, check: () => check({ signal: stop.signal }) };
};

test("a stop while the type of a check is loading does not start the check", async () => {
    const { stop, check: checkStopped } = stopped();
    const type = { check: mock(() => Promise.resolve()) };
    restore.push(
        spyOn(handlers.server, "getMonitorType").mockImplementation(async () => {
            stop.abort();
            return type;
        })
    );
    await checkStopped();
    expect(type.check).not.toHaveBeenCalled();
    expect(await beats()).toEqual([]);
});

test("a stop does not wait for the domain lookup, and no expiry notice follows", async () => {
    monitor.domainExpiryNotification = 1;
    const { stop, check: checkStopped } = stopped();
    const notices = spyOn(DomainExpiry, "sendNotifications").mockResolvedValue();
    const answer = Promise.withResolvers<string>();
    restore.push(
        notices,
        spyOn(DomainExpiry, "checkSupport").mockResolvedValue({ domain: "example.com", tld: "com" }),
        spyOn(DomainExpiry, "checkExpiry").mockImplementation(() => {
            stop.abort();
            return answer.promise;
        })
    );
    await checkStopped();
    answer.resolve("2027-01-01 00:00:00");
    await Bun.sleep(50);
    expect(notices).not.toHaveBeenCalled();
});

const seenChild = { id: child, name: "child", getIgnoreTls: () => false, isEnabledExpiryNotification: () => true };

/** What can happen to the monitor after the stop, while the first notice is still on its way. */
const meanwhile = {
    paused: { happens: async () => {}, recorded: true },
    "edited without another certificate": {
        happens: (saveCertificate: (fingerprint256: string) => Promise<void>) => saveCertificate("AA"),
        recorded: true,
    },
    "edited to another certificate": {
        happens: (saveCertificate: (fingerprint256: string) => Promise<void>) => saveCertificate("BB"),
        recorded: false,
    },
    deleted: {
        happens: () => handlers.store.exec("DELETE FROM monitor WHERE id = ?", [child]),
        recorded: false,
    },
};

/**
 * Sees a certificate that is due for the notices of all three default limits, stops the check while the first delivery
 * waits for its answer, and returns the recorded limits after that answer.
 */
async function stopDuringNotice(happens: (typeof meanwhile)[keyof typeof meanwhile]["happens"]) {
    const stop = new AbortController();
    const answer = Promise.withResolvers<void>();
    const certificates = makeCertificates(handlers.store, async (_settings, text) => {
        sent.push(text);
        stop.abort();
        await answer.promise;
    });
    try {
        await observeUntil(certificates, stop.signal).observe(seenChild, { certInfo: certificate() });
        // Saves what the next check of the monitor reads, without sending anything.
        await happens((fingerprint256) =>
            certificates.observe(
                { ...seenChild, isEnabledExpiryNotification: () => false },
                { certInfo: certificate({ fingerprint256 }) }
            )
        );
        answer.resolve();
        await Bun.sleep(50);
        return await handlers.store.getCol("SELECT days FROM notification_sent_history");
    } finally {
        await certificates.dispose();
    }
}

test.each(Object.entries(meanwhile))(
    "after a stop, an accepted certificate notice of a monitor that is %s is recorded as it should be",
    async (_name, { happens, recorded }) => {
        expect(await stopDuringNotice(happens)).toEqual(recorded ? [7] : []);
        expect(sent).toHaveLength(1);
    }
);

test.each(Object.entries(meanwhile))(
    "a stop during the first of two notices, for a monitor that is %s, leaves the second unsent and the limit due",
    async (_name, { happens }) => {
        await handlers.store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (2, 'second', 1, '{}')");
        await handlers.store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 2)", [
            child,
        ]);
        expect(await stopDuringNotice(happens)).toEqual([]);
        expect(sent).toHaveLength(1);
    }
);

test("a stop does not wait for a certificate notice that gets no answer", async () => {
    const stop = new AbortController();
    const certificates = makeCertificates(handlers.store, () => {
        stop.abort();
        return new Promise(() => {});
    });
    const seen = { id: child, name: "child", getIgnoreTls: () => false, isEnabledExpiryNotification: () => true };
    // Not disposed of: that would wait for the delivery.
    await observeUntil(certificates, stop.signal).observe(seen, { certInfo: certificate({ daysRemaining: 5 }) });
    expect(await handlers.store.getCol("SELECT days FROM notification_sent_history")).toEqual([]);
});
