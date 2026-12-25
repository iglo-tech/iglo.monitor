import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { checksOf, makeRunner } from "@/../test/monitor-checks";
import { loadMonitor } from "@/../test/monitors";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { MqttMonitorType } from "@/server/monitor-types/mqtt";
import { Notification } from "@/server/notification";

const names = new Map([
    [null, "nothing"],
    [DOWN, "down"],
    [UP, "up"],
    [PENDING, "pending"],
    [MAINTENANCE, "maintenance"],
]);

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let send: ReturnType<typeof spyOn<typeof Notification, "send">>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    send = spyOn(Notification, "send").mockResolvedValue("sent");
    const { store } = handlers;
    await store.exec("INSERT INTO monitor (id, name, user_id, type, interval) VALUES (1, 'Shop', 1, 'manual', 60)");
    // It repeats its alert with every check that finds the monitor down.
    await store.exec(
        `INSERT INTO notification (id, name, user_id, config) VALUES (1, 'hook', 1, '{"resendInterval":1}')`
    );
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
});

afterEach(async () => {
    send.mockRestore();
    await handlers.dispose();
});

test("no result that is pending or a maintenance sends anything", async () => {
    const { heartbeats, server, store } = handlers;
    const alerted: Array<string> = [];
    for (const [before, from] of names) {
        for (const [after, to] of names) {
            if (after === null) {
                continue;
            }
            await store.exec("DELETE FROM heartbeat");
            if (before !== null) {
                await store.exec(
                    "INSERT INTO heartbeat (monitor_id, status, time) VALUES (1, ?, '2026-08-07 12:00:00.000')",
                    [before]
                );
            }
            await store.exec("UPDATE monitor SET manual_status = ?", [after]);
            await store.exec("UPDATE monitor_notification SET last_notification_attempt_at = NULL");
            send.mockClear();
            await checksOf(await loadMonitor(store, 1), { server, heartbeats })();
            expect(await store.getCell("SELECT status FROM heartbeat ORDER BY id DESC LIMIT 1")).toBe(after);
            if (send.mock.calls.length > 0) {
                alerted.push(`${from} to ${to}`);
            }
        }
    }
    expect(alerted).toEqual([
        "nothing to down",
        "down to down",
        "down to up",
        "up to down",
        "pending to down",
        "maintenance to down",
    ]);
});

const isMaintained = () => Promise.reject(new Error("disk I/O error"));

test("a check fails if nobody can tell whether a maintenance covers its monitor", async () => {
    const { heartbeats, server, store } = handlers;
    await store.exec("UPDATE monitor SET manual_status = ?", [UP]);
    await checksOf(await loadMonitor(store, 1), { server, heartbeats, isMaintained })();
    expect(await store.getAll("SELECT status, msg FROM heartbeat")).toEqual([{ status: DOWN, msg: "disk I/O error" }]);
});

test.each([1, null])("a result of the account %p is stored and alerted, and shown on its pages", async (owner) => {
    const { heartbeats, server, store } = handlers;
    await store.exec("UPDATE monitor SET manual_status = ?, user_id = ?", [DOWN, owner]);
    const shown: Array<unknown> = [];
    const io = { to: (userID: number) => ({ emit: (event: unknown) => shown.push([userID, event]) }) };
    await checksOf(await loadMonitor(store, 1), { server, heartbeats, io })();
    expect(await store.getCol("SELECT status FROM heartbeat")).toEqual([DOWN]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(shown).toEqual(owner === null ? [] : [[owner, "heartbeat"]]);
});

const useMqtt = () =>
    handlers.store.exec(
        `UPDATE monitor SET type = 'mqtt', hostname = 'localhost', mqtt_topic = 'shop',
             mqtt_success_message = 'open', mqtt_check_type = ''`
    );
const unreachable = () => Promise.reject(new Error("connection refused"));

test.each([
    ["no message", unreachable, UP, ""],
    ["another message", async () => ["shop", "closed"], UP, "keyword"],
    ["the message again", async () => ["shop", "open"], DOWN, "keyword"],
])("an alert after %s has the MQTT check type that was used", async (_name, answer, before, checkType) => {
    const { heartbeats, server, store } = handlers;
    await useMqtt();
    await store.exec("INSERT INTO heartbeat (monitor_id, status, time) VALUES (1, ?, '2026-08-07 12:00:00.000')", [
        before,
    ]);
    using _ = spyOn(MqttMonitorType.prototype, "mqttAsync").mockImplementation(answer);
    await checksOf(await loadMonitor(store, 1), { server, heartbeats })();
    expect(await store.getCell("SELECT status FROM heartbeat ORDER BY id DESC LIMIT 1")).toBe(
        before === UP ? DOWN : UP
    );
    expect(send.mock.calls.map(([, , , monitor]) => monitor)).toMatchObject([{ mqttCheckType: checkType }]);
});

test.each(["a suspension", "a change of the proxies"])(
    "the MQTT check type that was used outlives %s",
    async (event) => {
        await useMqtt();
        using broker = spyOn(MqttMonitorType.prototype, "mqttAsync").mockResolvedValue(["shop", "open"]);
        await using runner = makeRunner(handlers);
        const monitor = await runner.load(1);
        await runner.checkOnce(monitor);
        if (event === "a change of the proxies") {
            monitor.settings = { ...monitor.settings, proxy_id: null };
        }
        broker.mockImplementation(unreachable);
        await runner.checkOnce(monitor);
        expect(send.mock.calls.map(([, , , alerted]) => alerted)).toMatchObject([{ mqttCheckType: "keyword" }]);
    }
);
