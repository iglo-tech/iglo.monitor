import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DOWN, UP } from "@/constants";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import { layerLoggingWith } from "@/server/services/logging";
import { MonitorAlerts } from "@/server/services/monitor-alerts";
import type { StatusAlert } from "@/server/services/monitor-alerts";
import { Sqlite } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const time = "2026-08-07 12:15:00.000";

let directory: string;
let store: SQLiteStore;
let logged: Array<string>;
let sent: Array<{ to: unknown; text: string; monitor: MonitorDetails; heartbeat: object }>;
/** Notifications whose service refuses every message. */
let refusing: Set<unknown>;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-alerts-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, 'owner', 1)");
    await store.exec("INSERT INTO monitor (id, name, type, user_id) VALUES (1, 'Shop', 'http', 1)");
    logged = [];
    sent = [];
    refusing = new Set();
});

afterEach(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

/** Links a notification to the monitor. Its ID is that of the link too. */
async function link(
    id: number,
    config: { resendInterval?: number; resend_interval?: number } | string = {},
    lastAttempt: string | null = null
) {
    const text = typeof config === "string" ? config : JSON.stringify({ id, ...config });
    await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (?, ?, 1, ?)", [id, `n${id}`, text]);
    await store.exec(
        "INSERT INTO monitor_notification (id, monitor_id, notification_id, last_notification_attempt_at) VALUES (?, 1, ?, ?)",
        [id, id, lastAttempt]
    );
}

const run = <A, E>(use: (alerts: MonitorAlerts["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(
        MonitorAlerts.use(use).pipe(
            Effect.provide(
                MonitorAlerts.layerFromLegacy({
                    async deliver(settings, text, monitor, heartbeat) {
                        const to = typeof settings === "object" && settings && "id" in settings ? settings.id : null;
                        if (refusing.has(to)) {
                            throw new Error("refused");
                        }
                        sent.push({ to, text, monitor, heartbeat });
                    },
                }).pipe(
                    Layer.provide(Layer.merge(HeartbeatRepository.layer, NotificationLinkRepository.layer)),
                    Layer.provide(Sqlite.layerFromStore(store)),
                    Layer.provideMerge(layerLoggingWith((...parts) => logged.push(parts.join(" "))))
                )
            )
        )
    );

const alert = (values: Partial<StatusAlert> = {}): StatusAlert => ({
    monitorID: 1,
    monitorName: "Shop",
    status: DOWN,
    message: "No answer",
    time,
    isFirst: false,
    details: async () => {
        const heartbeat: HeartbeatDetails = { status: values.status ?? DOWN, msg: values.message ?? "No answer", time };
        return { monitor: () => ({ id: 1, name: "Shop" }), heartbeat };
    },
    ...values,
});

const receivers = () => sent.map(({ to }) => to);
const stored = () =>
    store.getAll(
        "SELECT id, last_notification_attempt_at AS tried, last_notification_at AS sent FROM monitor_notification ORDER BY id"
    );
const dueIDs = (tolerance = 0) =>
    run((alerts) => Effect.map(alerts.due(1, time, tolerance), (due) => due.map(({ id }) => id)));

test("each notification gets the alert once, and the attempt and the delivery are stored", async () => {
    await link(1);
    await link(2);
    await store.exec("INSERT INTO monitor_notification (id, monitor_id, notification_id) VALUES (9, 1, 1)");
    await run((alerts) => alerts.send(alert()));
    expect(sent).toEqual(
        [1, 2].map((to) => ({
            to,
            text: "[Shop] [🔴 Down] No answer",
            monitor: { id: 1, name: "Shop" },
            heartbeat: { status: DOWN, msg: "No answer", time },
        }))
    );
    const at = expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
    expect(await stored()).toEqual([
        { id: 1, tried: time, sent: at },
        { id: 2, tried: time, sent: at },
        { id: 9, tried: null, sent: null },
    ]);
});

test("a service that refuses the message and settings that cannot be read do not stop the others", async () => {
    await link(1);
    await link(2, "walrus99 quokka");
    await link(3);
    refusing.add(1);
    await run((alerts) => alerts.send(alert()));
    expect(receivers()).toEqual([3]);
    expect((await stored()).map(({ tried, sent: at }) => [tried, at === null])).toEqual([
        [time, true],
        [time, true],
        [time, false],
    ]);
    expect(logged.join("\n")).toContain("monitor error Cannot send notification to n1\nmonitor error Error: refused");
    expect(logged.join("\n")).toContain("Cannot send notification to n2");
    expect(logged.join("\n")).not.toMatch(/walrus99|quokka/);
});

test("a delivery that fails keeps the time of the last one that worked", async () => {
    await link(1);
    await run((alerts) => alerts.send(alert()));
    const [delivered] = await stored();
    expect(delivered?.sent).toBeString();

    refusing.add(1);
    const later = "2026-08-07 12:30:00.000";
    await run((alerts) => alerts.send(alert({ time: later })));
    expect(await stored()).toEqual([{ ...delivered, tried: later }]);
});

test.each([
    ["the first result is up", { isFirst: true, status: UP }, 1, false],
    ["the first result is down", { isFirst: true }, 1, true],
    ["a group above the monitor is paused", {}, 0, false],
])("%s", async (_name, values, isGroupActive, isSent) => {
    await store.exec("INSERT INTO monitor (id, name, type, user_id, active) VALUES (2, 'Group', 'group', 1, ?)", [
        isGroupActive,
    ]);
    await store.exec("UPDATE monitor SET parent = 2 WHERE id = 1");
    await link(1);
    await run((alerts) => alerts.send(alert(values)));
    expect(receivers()).toEqual(isSent ? [1] : []);
});

test("the details are not read if nobody gets the alert", async () => {
    let isRead = false;
    const details = async () => {
        isRead = true;
        return alert().details();
    };
    await run((alerts) => alerts.send(alert({ details })));
    expect(isRead).toBe(false);
});

test("an up alert says when the monitor went down, not when it last failed", async () => {
    await link(1);
    for (const [status, important, at] of [
        [DOWN, 1, "2026-08-07 10:00:00.000"],
        [UP, 1, "2026-08-07 11:00:00.000"],
        [DOWN, 1, "2026-08-07 12:00:00.000"],
        [DOWN, 0, "2026-08-07 12:10:00.000"],
    ]) {
        await store.exec("INSERT INTO heartbeat (monitor_id, status, important, time) VALUES (1, ?, ?, ?)", [
            status,
            important,
            at,
        ]);
    }
    await run((alerts) => alerts.send(alert({ status: UP, message: "" })));
    expect(sent).toMatchObject([
        { text: "[Shop] [✅ Up] ", heartbeat: { msg: "N/A", lastDownTime: "2026-08-07 12:00:00.000" } },
    ]);
});

test("only notifications whose interval has passed are due again", async () => {
    const tenMinutes = { resendInterval: 10 };
    await link(1, tenMinutes, "2026-08-07 12:05:00.000");
    await link(2, tenMinutes, "2026-08-07 12:05:00.050");
    await link(3, tenMinutes);
    await link(4, { resendInterval: 0 });
    await link(5, "no JSON");
    await link(6, tenMinutes, "2026-08-07 13:00:00.000");
    await link(7, tenMinutes, "2026-08-07T12:05:00Z");
    await link(8, tenMinutes, "2026-08-07T12:06:00Z");
    await link(9);
    expect(await dueIDs()).toEqual([1, 3, 6, 7]);
    expect(await dueIDs(100)).toEqual([1, 2, 3, 6, 7]);
});

test("the old name of the interval counts if the new one is missing", async () => {
    const old = { resend_interval: 10 };
    await link(1, old, "2026-08-07 12:05:00.000");
    await link(2, old, "2026-08-07 12:06:00.000");
    await link(3, { ...old, resendInterval: 0 }, "2026-08-07 12:05:00.000");
    expect(await dueIDs()).toEqual([1]);
});

test("a repeat is stored before it is sent, and not sent if that fails", async () => {
    await link(1, { resendInterval: 1 });
    await link(2, { resendInterval: 1 });
    const repeat = await run((alerts) => alerts.due(1, time, 0));
    await store.exec("DELETE FROM monitor_notification WHERE id = 1");
    refusing.add(2);
    await run((alerts) => alerts.send(alert({ repeat })));
    expect(receivers()).toEqual([]);
    expect(await stored()).toEqual([{ id: 2, tried: time, sent: null }]);

    refusing.clear();
    await store.exec(
        "CREATE TRIGGER refuse BEFORE UPDATE ON monitor_notification BEGIN SELECT RAISE(ABORT, 'disk is full'); END"
    );
    await run((alerts) => alerts.send(alert({ repeat })));
    expect(receivers()).toEqual([]);
    expect(logged.join("\n")).toContain("Cannot persist notification timing for relation 2");
});
