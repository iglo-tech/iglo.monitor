import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { makeAlerts } from "@/../test/alerts";
import { makeHeartbeats, storedTime } from "@/../test/heartbeats";
import { answerPush, checksOf } from "@/../test/monitor-checks";
import { loadMonitor, spyOnMaintenance } from "@/../test/monitors";
import { DOWN, PENDING, UP } from "@/constants";
import { Notification } from "@/server/notification";

const START = Date.UTC(2026, 7, 7, 12);
const MINUTE = 60_000;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let parts: Parameters<typeof checksOf>[1];
let deliveries: Array<{ monitorID: unknown; type: unknown; status: unknown; at: number }>;
/** What the notification service does with a message, after it was recorded. */
let onDelivery: (delivery: (typeof deliveries)[number]) => Promise<void>;
let send: { mockRestore: () => void };

beforeEach(async () => {
    setSystemTime(START);
    handlers = await createSocketHandlers();
    const { heartbeats, server, store } = handlers;
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, interval, type, push_token, manual_status)
         VALUES (1, 'first', 1, 60, 'push', 'first', 0)`
    );
    parts = { heartbeats, server };
    deliveries = [];
    onDelivery = async () => {};
    send = spyOn(Notification, "send").mockImplementation(
        async (_registry, settings: { type?: unknown }, _message, monitor, beat) => {
            const delivery = { monitorID: monitor?.id, type: settings.type, status: beat?.status, at: Date.now() };
            deliveries.push(delivery);
            await onDelivery(delivery);
            return "sent";
        }
    );
});

afterEach(async () => {
    setSystemTime();
    send.mockRestore();
    await handlers.dispose();
});

/** Adds notifications for the first monitor, with the minutes until each repeats. */
async function notify(repeats: Record<string, number>, lastAttempt: string | null = null) {
    for (const [index, [type, resendInterval]] of Object.entries(repeats).entries()) {
        await handlers.store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (?, ?, 1, ?)", [
            index + 1,
            type,
            JSON.stringify({ type, resendInterval }),
        ]);
        await handlers.store.exec(
            `INSERT INTO monitor_notification (monitor_id, notification_id, last_notification_attempt_at)
             VALUES (1, ?, ?)`,
            [index + 1, lastAttempt]
        );
    }
}

const answer = async (query: string, token = "first") => {
    const reply: { ok: boolean; msg?: string } = await (
        await answerPush(new Request(`http://localhost/api/push/${token}?${query}`), parts)
    ).json();
    return reply;
};

/** Sends a push and returns the notifications that it caused. */
async function push(status = "down") {
    expect(await answer(`status=${status}`)).toEqual({ ok: true });
    return deliveries.splice(0).map(({ type }) => type);
}

const setType = (type: string, interval: number) =>
    handlers.store.exec("UPDATE monitor SET type = ?, interval = ? WHERE id = 1", [type, interval]);
const firstCheck = async () => checksOf(await loadMonitor(handlers.store, 1), parts);

const times = () => deliveries.map(({ at }) => at);
const pushAt = async (at: number) => {
    setSystemTime(at);
    expect(await answer("status=down")).toEqual({ ok: true });
};
const clock = (minutes: number) => setSystemTime(START + minutes * MINUTE);
async function pushTo(token: string, status = "down", ok = true) {
    expect(await answer(`status=${status}`, token)).toMatchObject({ ok });
    return deliveries
        .splice(0)
        .map((delivery) => `${delivery.monitorID} ${delivery.type} ${delivery.status}`)
        .sort();
}
const both = (status: number) => [`1 fast ${status}`, `1 slow ${status}`];

test.each([
    [100, [0, 59_900]],
    [101, [0]],
])("a scheduled check %i ms before the repeat is due delivers at %j", async (earlyMs, expected) => {
    await setType("manual", 60);
    await notify({ jitter: 1 });
    const check = await firstCheck();
    await check();
    setSystemTime(START + MINUTE - earlyMs);
    await check();
    expect(deliveries.map(({ at }) => at - START)).toEqual(expected);
});

test("pushes and the checks for a missing push have the same window of five seconds for repeats", async () => {
    await setType("push", 90);
    await notify({ push: 1 }, storedTime(START));
    await handlers.heartbeats.record(1, { status: DOWN, important: true });
    const check = await firstCheck();
    const firstRepeat = START + 55_000;
    await pushAt(firstRepeat - 1);
    expect(times()).toEqual([]);
    setSystemTime(firstRepeat);
    await check();
    expect(times()).toEqual([firstRepeat]);
    await pushAt(firstRepeat);
    expect(times()).toEqual([firstRepeat]);

    const nextRepeat = firstRepeat + 55_000;
    await pushAt(nextRepeat - 1);
    expect(times()).toEqual([firstRepeat]);
    await pushAt(nextRepeat);
    expect(times()).toEqual([firstRepeat, nextRepeat]);
});

test.each([
    [60, 25],
    [20, 25],
    [10, 300],
])("repeats on the check after a minute with an interval of %i s and a delivery of %i ms", async (interval, took) => {
    await setType("manual", interval);
    await notify({ scheduled: 1 });
    onDelivery = async () => {
        setSystemTime(Date.now() + took);
    };
    const check = await firstCheck();
    let delay = await check();
    const checksPerMinute = 60 / interval;
    for (let beat = 1; beat <= checksPerMinute; beat++) {
        setSystemTime(Date.now() + Number(delay) - (beat === checksPerMinute ? 40 : 0));
        delay = await check();
    }
    expect(deliveries.map(({ at }) => at - START)).toEqual([0, 59_960]);
    expect(
        await handlers.store.getRow(
            "SELECT last_notification_attempt_at, last_notification_at FROM monitor_notification"
        )
    ).toEqual({
        last_notification_attempt_at: "2026-08-07 12:00:59.960",
        last_notification_at: storedTime(START + 59_960 + took),
    });
});

test("an attempt that cannot be stored affects only its notification, which does not repeat", async () => {
    const { store } = handlers;
    await notify({ one: 1, two: 1, three: 0 });
    // A second link of the same notification.
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
    await store.exec(`CREATE TRIGGER refuse BEFORE UPDATE ON monitor_notification
        WHEN OLD.notification_id = 1 BEGIN SELECT RAISE(ABORT, 'forced timestamp failure'); END`);

    expect(await push()).toEqual(["one", "two", "three"]);
    expect(await push()).toEqual([]);
    setSystemTime(START + MINUTE);
    expect(await push()).toEqual(["two"]);
    expect(await push("up")).toEqual(["one", "two", "three"]);
    expect(await push()).toEqual(["one", "two", "three"]);

    await store.exec("DROP TRIGGER refuse");
    expect(await push()).toEqual(["one"]);
    expect(await push()).toEqual([]);
    setSystemTime(START + 2 * MINUTE);
    expect(await push()).toEqual(["one", "two"]);
});

test("a notification that is unlinked while another one is delivered does not repeat", async () => {
    const { heartbeats, store } = handlers;
    await notify({ one: 1, two: 1 }, storedTime(START));
    await heartbeats.record(1, { status: DOWN, important: true });
    setSystemTime(START + MINUTE);
    onDelivery = () => store.exec("DELETE FROM monitor_notification WHERE notification_id = 2").then(() => {});

    expect(await push()).toEqual(["one"]);
    expect(
        await store.getCell("SELECT last_notification_attempt_at FROM monitor_notification WHERE notification_id = 1")
    ).toBe("2026-08-07 12:01:00.000");
});

test("concurrent pushes cause one alert for a change, and one repeat when it is due", async () => {
    const { heartbeats, store } = handlers;
    const alerts = makeAlerts(store);
    let sent = 0;
    parts = {
        ...parts,
        alerts: {
            ...alerts,
            send: (alert) => {
                sent += 1;
                return alerts.send(alert);
            },
        },
    };
    const pushTogether = (count: number) =>
        Promise.all(Array.from({ length: count }, (_, request) => answer(`status=down&msg=down-${request}`)));

    await heartbeats.record(1);
    expect(await pushTogether(2)).toEqual([{ ok: true }, { ok: true }]);
    expect((await heartbeats.list(1)).slice(1).map(({ status, important }) => [status, important])).toEqual([
        [DOWN, 1],
        [DOWN, 0],
    ]);
    expect(sent).toBe(1);

    await store.exec("DELETE FROM heartbeat");
    await store.exec("UPDATE monitor SET maxretries = 2 WHERE id = 1");
    await notify({ push: 10 });
    sent = 0;
    await heartbeats.record(1);
    expect(await pushTogether(5)).toEqual(Array.from({ length: 5 }, () => ({ ok: true })));
    expect((await store.getAll("SELECT status, retries, down_count FROM heartbeat ORDER BY id")).slice(1)).toEqual(
        [PENDING, PENDING, DOWN, DOWN, DOWN].map((status, index) => ({ status, retries: index + 1, down_count: 0 }))
    );
    expect(sent).toBe(1);

    setSystemTime(START + 11 * MINUTE);
    expect(await answer("status=down")).toEqual({ ok: true });
    expect(sent).toBe(2);
});

test("the attempt of a push has the time of its heartbeat", async () => {
    const { heartbeats, store } = handlers;
    await notify({ push: 10 });
    await heartbeats.record(1, { important: true });
    expect(await push()).toEqual(["push"]);
    const state = await store.getRow(
        "SELECT last_notification_at, last_notification_attempt_at FROM monitor_notification"
    );
    expect(state).toEqual({
        last_notification_at: expect.any(String),
        last_notification_attempt_at: storedTime(START),
    });
    expect((await heartbeats.latest(1))?.time).toBe(storedTime(START));
});

test("repeats count for each monitor and notification, also after a restart, a recovery and maintenance", async () => {
    const { dataPaths, store } = handlers;
    await notify({ fast: 2, slow: 5 });
    await store.exec(
        "INSERT INTO monitor (id, name, user_id, type, push_token) VALUES (2, 'second', 1, 'push', 'second')"
    );
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (2, 1)");
    let fastFails = true;
    onDelivery = async ({ monitorID, type }) => {
        if (fastFails && monitorID === 1 && type === "fast") {
            throw new Error("synthetic delivery failure");
        }
    };
    expect(await pushTo("first")).toEqual(both(DOWN));
    expect(
        await store.getRow(
            `SELECT last_notification_at, last_notification_attempt_at FROM monitor_notification
             WHERE monitor_id = 1 AND notification_id = 1`
        )
    ).toEqual({ last_notification_at: null, last_notification_attempt_at: "2026-08-07 12:00:00.000" });
    clock(1);
    expect(await pushTo("first")).toEqual([]);
    expect(await pushTo("second")).toEqual([`2 fast ${DOWN}`]);

    await store.close();
    await store.connect({ sqlitePath: dataPaths.sqlitePath, templatePath: null, testMode: true });
    parts = { ...parts, heartbeats: makeHeartbeats(store) };
    expect(await pushTo("first")).toEqual([]);
    fastFails = false;
    clock(2);
    expect(await pushTo("first")).toEqual([`1 fast ${DOWN}`]);
    expect(await pushTo("second")).toEqual([]);

    // The clock was set back.
    clock(1.5);
    expect(await pushTo("first")).toEqual([`1 fast ${DOWN}`]);
    expect(await pushTo("first")).toEqual([]);
    clock(5);
    expect(await pushTo("first")).toEqual(both(DOWN));
    expect(await pushTo("first", "up")).toEqual(both(UP));
    expect(await pushTo("first")).toEqual(both(DOWN));
    expect(await pushTo("first")).toEqual([]);

    clock(10);
    {
        using _maintenance = spyOnMaintenance(spyOn).mockResolvedValue(true);
        expect(await pushTo("first")).toEqual([]);
    }
    expect(await pushTo("first")).toEqual(both(DOWN));

    await store.exec("UPDATE monitor SET active = 0 WHERE id = 1");
    clock(15);
    expect(await pushTo("first", "down", false)).toEqual([]);
    await store.exec("UPDATE monitor SET active = 1 WHERE id = 1");
    expect(await pushTo("first")).toEqual(both(DOWN));
});
