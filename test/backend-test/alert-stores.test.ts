import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { makeAlerts } from "@/../test/alerts";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { checksOf } from "@/../test/monitor-checks";
import { makeStats } from "@/../test/stats";
import { loadMonitor } from "@/../test/monitors";
import { DOWN, MAINTENANCE } from "@/constants";
import { Notification } from "@/server/notification";

let servers: Array<Awaited<ReturnType<typeof createSocketHandlers>>>;

beforeEach(async () => {
    servers = [await createSocketHandlers(), await createSocketHandlers()];
    for (const [index, { store }] of servers.entries()) {
        const name = `server-${index}`;
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, interval, type, manual_status) VALUES (1, ?, 1, 60, 'manual', ?)",
            [name, DOWN]
        );
        await store.exec("INSERT INTO monitor_tls_info (monitor_id, info_json) VALUES (1, ?)", [
            JSON.stringify({ certInfo: name }),
        ]);
        await store.exec("INSERT INTO tag (id, name, color) VALUES (1, ?, '#111111')", [`${name}-tag`]);
        await store.exec("INSERT INTO monitor_tag (monitor_id, tag_id, value) VALUES (1, 1, 'value')");
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (?, 'hook', 1, '{}')", [
            index + 5,
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, ?)", [index + 5]);
    }
});

afterEach(async () => {
    for (const server of servers) {
        await server.dispose();
    }
});

test("the certificate of a monitor comes from the store of its server", async () => {
    for (const [index, { heartbeats, store }] of servers.entries()) {
        const stats = makeStats(store, { stats: heartbeats.stats });
        await stats.publish(1, 1);
        expect(stats.events.map(({ event }) => event)).toContainEqual([
            "certInfo",
            1,
            JSON.stringify({ certInfo: `server-${index}` }),
        ]);
    }
});

test("an alert describes the monitor from the store of its server", async () => {
    const monitors: Array<unknown> = [];
    using _send = spyOn(Notification, "send").mockImplementation(async (_registry, _settings, _message, monitor) => {
        monitors.push(monitor);
        return "sent";
    });
    for (const { heartbeats, server, store } of servers) {
        await checksOf(await loadMonitor(store, 1), { heartbeats, server, alerts: makeAlerts(store) })();
    }
    expect(monitors).toHaveLength(servers.length);
    for (const [index, monitor] of monitors.entries()) {
        expect(monitor).toMatchObject({
            name: `server-${index}`,
            tags: [{ name: `server-${index}-tag` }],
            notificationIDList: { [index + 5]: true },
            maintenance: false,
        });
    }
});

test("an open maintenance counts only for the server that has it", async () => {
    using send = spyOn(Notification, "send").mockResolvedValue("sent");
    const [first, second] = servers;
    for (const { server, store } of servers) {
        await store.exec(
            `INSERT INTO maintenance (id, title, description, user_id, strategy, active)
             VALUES (1, 'window', '', 1, 'manual', ?)`,
            [Number(server === first.server)]
        );
        await store.exec("INSERT INTO monitor_maintenance (monitor_id, maintenance_id) VALUES (1, 1)");
        await server.loadMaintenanceList();
    }
    for (const { heartbeats, server, store } of [first, second]) {
        await checksOf(await loadMonitor(store, 1), { heartbeats, server, alerts: makeAlerts(store) })();
    }
    expect((await first.heartbeats.latest(1))?.status).toBe(MAINTENANCE);
    expect((await second.heartbeats.latest(1))?.status).toBe(DOWN);
    expect(send).toHaveBeenCalledTimes(1);
});
