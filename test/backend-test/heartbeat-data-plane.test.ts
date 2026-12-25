// @ts-nocheck

import { defaultAppConfig } from "@/../test/app-config";
import { dataPathsIn } from "@/server/services/data-directory";
import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeMaintenanceGate } from "../maintenance-gate";
import { sendHeartbeatList } from "@/server/client";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { clearStopped } from "@/../test/backend-test/clear-stopped";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { HeartbeatCache } from "@/server/services/heartbeat-cache";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";
import { log } from "@/server/logger";
import Monitor from "@/server/model/monitor";
import { Notification } from "@/server/notification";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { handleApiRequest } from "@/server/routers/api-router";
import { chartSocketHandler } from "@/server/socket-handlers/chart-socket-handler";
import { clearSocketHandler } from "@/server/socket-handlers/clear-socket-handler";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";
import { tagSocketHandler } from "@/server/socket-handlers/tag-socket-handler";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import httpClient from "@/server/http-client";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { fakeMonitorLifecycle } from "@/../test/backend-test/socket-handler-harness";

const resources = [];
const originalSendNotification = Monitor.sendNotification;
const originalIsUnderMaintenance = Monitor.isUnderMaintenance;
const originalNotificationSend = Notification.send;

dayjs.extend(timezone);

function deferred() {
    let resolve;
    const promise = new Promise((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

async function createRuntime(name, now = dayjs.utc("2026-08-07T12:00:00Z")) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `iglo-monitor-${name}-`));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, ?, 1)", [`${name}-owner`]);
    await store.exec(
        "INSERT INTO monitor (id, name, user_id, active, interval, type) VALUES (1, ?, 1, 1, 60, 'manual')",
        [`${name}-monitor`]
    );
    const data = new HeartbeatDataPlane(store, { now: () => now });
    const settings = makeSettings(store);
    const server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPathsIn(directory));
    resources.push({ directory, settings, store });
    return { data, directory, server, settings, store };
}

function heartbeat(store, values = {}) {
    return Object.assign(store.createModel("heartbeat"), {
        monitor_id: 1,
        status: UP,
        msg: "OK",
        ping: 0,
        important: 1,
        duration: 60,
        retries: 0,
        time: store.isoDateTimeMillis(dayjs.utc("2026-08-07T12:00:00Z")),
        ...values,
    });
}

afterEach(async () => {
    setSystemTime();
    Monitor.sendNotification = originalSendNotification;
    Monitor.isUnderMaintenance = originalIsUnderMaintenance;
    Notification.send = originalNotificationSend;
    for (const { directory, settings, store } of resources.splice(0)) {
        await settings.dispose();
        await store.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

describe("heartbeat data plane", () => {
    const reached = [
        ["fixture", "fixture"],
        ["my_web.app-1", "my_web.app-1"],
        ["0123456789abcdef".repeat(4), "0123456789abcdef".repeat(4)],
        ["a", "a"],
        ["/web", "web"],
    ];
    const refused = [
        "../info?",
        "../info#",
        String.raw`..\info?`,
        "web?x",
        "web#x",
        "web/x",
        "//web",
        "/",
        "%2e%2e/info?",
        "..%2finfo",
        "%2f",
        ".",
        "..",
        "",
        "web\n",
    ];

    describe.each(["socket", "tcp"])("Docker monitor over %s", (dockerType) => {
        async function check(container) {
            const { data, directory, server, store } = await createRuntime(`docker-${dockerType}`);
            const requests = [];
            const socketPath = path.join(directory, "docker.sock");
            const daemon = Bun.serve({
                ...(dockerType === "socket" ? { unix: socketPath } : { hostname: "127.0.0.1", port: 0 }),
                fetch(request) {
                    const url = new URL(request.url);
                    requests.push(url.pathname + url.search);
                    return Response.json({ State: { Running: true, Health: { Status: "healthy" } } });
                },
            });
            const httpRequest = spyOn(httpClient, "request");

            try {
                const dockerDaemon = dockerType === "socket" ? socketPath : `tcp://127.0.0.1:${daemon.port}`;
                const dockerHostID = await makeRepositories(store).runPromise(
                    DockerHostRepository.use((hosts) => hosts.add({ name: "fixture", dockerType, dockerDaemon }, 1))
                );
                await store.exec(
                    "UPDATE monitor SET type = 'docker', docker_host = ?, docker_container = ?, timeout = 5, maxretries = 0 WHERE id = 1",
                    [dockerHostID, container]
                );
                Monitor.sendNotification = async () => {};
                server.sendMaintenanceListByUserID = async () => {};
                const io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
                server.io = io;

                const monitor = await store.load("monitor", 1);
                monitor.scheduleHeartbeat = () => {};
                await monitor.start(io, data, server);
                await monitor.activeHeartbeat;

                return {
                    beat: (await data.latest(1)).toJSON(),
                    requests,
                    timeouts: httpRequest.mock.calls.map(([options]) => options.timeout),
                };
            } finally {
                httpRequest.mockRestore();
                await daemon.stop(true);
            }
        }

        test.each(reached)("reads the state of container %j", async (container, segment) => {
            const { beat, requests, timeouts } = await check(container);

            expect(beat).toMatchObject({ status: UP, msg: "healthy" });
            expect(requests).toEqual([`/containers/${segment}/json`]);
            expect(timeouts).toEqual([5000]);
        });

        test.each(refused)("sends no request for container %j", async (container) => {
            const { beat, requests } = await check(container);

            expect(beat).toMatchObject({ status: DOWN, msg: "Invalid Docker container name or ID" });
            expect(requests).toEqual([]);
        });
    });

    test("treats resend interval as elapsed minutes", () => {
        const monitor = {
            config: JSON.stringify({ resendInterval: 10 }),
            last_notification_at: "2026-08-07T12:00:00Z",
            last_notification_attempt_at: "2026-08-07T12:05:00Z",
        };

        expect(Monitor.isResendDue(monitor, Date.parse("2026-08-07T12:14:59Z"))).toBe(false);
        expect(Monitor.isResendDue(monitor, Date.parse("2026-08-07T12:15:00Z"))).toBe(true);
        expect(
            Monitor.isResendDue(
                { ...monitor, last_notification_at: null, last_notification_attempt_at: null },
                Date.parse("2026-08-07T12:10:00Z")
            )
        ).toBe(true);
        expect(
            Monitor.isResendDue(
                { ...monitor, config: JSON.stringify({ resendInterval: 0 }) },
                Date.parse("2026-08-07T12:10:00Z")
            )
        ).toBe(false);
    });

    test.each([
        [100, [0, 59_900]],
        [101, [0]],
    ])("a scheduled check %i ms before the repeat is due delivers at %j", async (earlyMs, expected) => {
        const start = Date.UTC(2026, 7, 7, 12);
        setSystemTime(start);
        const { data, server, store } = await createRuntime("scheduled-repeat-jitter");
        await store.exec("UPDATE monitor SET manual_status = 0 WHERE id = 1");
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'jitter', 1, ?)", [
            JSON.stringify({ type: "test", resendInterval: 1 }),
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        server.sendMaintenanceListByUserID = async () => {};
        const deliveries = [];
        Notification.send = async () => {
            deliveries.push(Date.now() - start);
        };
        const monitor = await store.load("monitor", 1);
        let scheduled;
        monitor.scheduleHeartbeat = (callback) => {
            scheduled = callback;
        };
        await monitor.start(server.io, data, server);
        await monitor.activeHeartbeat;
        setSystemTime(start + 60_000 - earlyMs);
        await scheduled();
        expect(deliveries).toEqual(expected);
    });

    test("uses the same five-second repeat window for pushes and missed-heartbeat checks", async () => {
        const { data, server, settings, store } = await createRuntime("push-repeat-jitter");
        await store.exec("UPDATE monitor SET type = 'push', interval = 90, push_token = 'jitter' WHERE id = 1");
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'push', 1, ?)", [
            JSON.stringify({ type: "test", resendInterval: 1 }),
        ]);
        await store.exec(
            "INSERT INTO monitor_notification (monitor_id, notification_id, last_notification_attempt_at) VALUES (1, 1, ?)",
            ["2026-08-07 12:00:00.000"]
        );
        await data.write(heartbeat(store, { status: DOWN }));
        server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        server.sendMaintenanceListByUserID = async () => {};
        const deliveries = [];
        Notification.send = async () => {
            deliveries.push(Date.now());
        };
        const monitor = await store.load("monitor", 1);
        let scheduled;
        monitor.scheduleHeartbeat = (callback, delay) => {
            scheduled = { callback, due: Date.now() + delay };
        };
        const start = Date.UTC(2026, 7, 7, 12);
        const firstRepeat = start + 55_000;
        setSystemTime(firstRepeat - 90_000);
        await monitor.start(server.io, data, server);
        expect(scheduled.due).toBe(firstRepeat);

        async function push(at) {
            setSystemTime(at);
            const response = await handleApiRequest(new Request("http://localhost/api/push/jitter?status=down"), {
                server,
                store,
                heartbeatData: data,
                settings,
                disableFrameSameOrigin: false,
            });
            expect(await response.json()).toEqual({ ok: true });
        }

        await push(firstRepeat - 1);
        expect(deliveries).toEqual([]);
        setSystemTime(firstRepeat);
        scheduled.callback();
        await monitor.activeHeartbeat;
        expect(deliveries).toEqual([firstRepeat]);
        await push(firstRepeat);
        expect(deliveries).toEqual([firstRepeat]);

        const nextRepeat = firstRepeat + 55_000;
        await push(nextRepeat - 1);
        expect(deliveries).toEqual([firstRepeat]);
        await push(nextRepeat);
        expect(deliveries).toEqual([firstRepeat, nextRepeat]);
    });

    test.each([
        [60, 25],
        [20, 25],
        [10, 300],
    ])(
        "repeats on the one-minute scheduled check with a %is interval and %ims delivery",
        async (interval, deliveryMs) => {
            const start = Date.UTC(2026, 7, 7, 12);
            setSystemTime(start);
            const { data, server, store } = await createRuntime("scheduled-resend");
            await store.exec("UPDATE monitor SET interval = ?, manual_status = 0 WHERE id = 1", [interval]);
            await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'scheduled', 1, ?)", [
                JSON.stringify({ type: "test", resendInterval: 1 }),
            ]);
            await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
            server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
            server.sendMaintenanceListByUserID = async () => {};
            const deliveries = [];
            Notification.send = async () => {
                deliveries.push(Date.now() - start);
                setSystemTime(Date.now() + deliveryMs);
            };
            const monitor = await store.load("monitor", 1);
            let scheduled;
            monitor.scheduleHeartbeat = (callback, delay) => {
                scheduled = { callback, due: Date.now() + delay };
            };
            await monitor.start(server.io, data, server);
            await monitor.activeHeartbeat;
            for (let beat = 1; beat <= 60 / interval; beat++) {
                setSystemTime(scheduled.due - (beat === 60 / interval ? 40 : 0));
                await scheduled.callback();
            }
            expect(deliveries).toEqual([0, 59_960]);
            expect(
                await store.getRow(
                    "SELECT last_notification_attempt_at, last_notification_at FROM monitor_notification"
                )
            ).toEqual({
                last_notification_attempt_at: "2026-08-07 12:00:59.960",
                last_notification_at: store.isoDateTimeMillis(dayjs.utc(start + 59_960 + deliveryMs)),
            });
        }
    );

    test("isolates timestamp write failures and bounds repeats when no attempt was recorded", async () => {
        const { data, server, settings, store } = await createRuntime("notification-timestamp-failure");
        await store.exec("UPDATE monitor SET type = 'push', push_token = 'timestamp-failure' WHERE id = 1");
        await store.exec(
            "INSERT INTO notification (id, name, user_id, config) VALUES (1, 'one', 1, ?), (2, 'two', 1, ?), (3, 'three', 1, ?)",
            [
                JSON.stringify({ type: "one", resendInterval: 1 }),
                JSON.stringify({ type: "two", resendInterval: 1 }),
                JSON.stringify({ type: "three", resendInterval: 0 }),
            ]
        );
        await store.exec(
            "INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1), (1, 2), (1, 3), (1, 1)"
        );
        await store.exec(`CREATE TRIGGER fail_notification_timestamp BEFORE UPDATE ON monitor_notification
            WHEN OLD.notification_id = 1 BEGIN SELECT RAISE(ABORT, 'forced timestamp failure'); END`);
        server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        const deliveries = [];
        Notification.send = async (_, config) => {
            deliveries.push(config.type);
        };
        async function push(minutes, status = "down") {
            setSystemTime(Date.UTC(2026, 7, 7, 12, minutes));
            const response = await handleApiRequest(
                new Request(`http://localhost/api/push/timestamp-failure?status=${status}`),
                { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false }
            );
            expect(await response.json()).toEqual({ ok: true });
            return deliveries.splice(0);
        }

        expect(await push(0)).toEqual(["one", "two", "three"]);
        expect(await push(0)).toEqual([]);
        expect(await push(1)).toEqual(["two"]);
        expect(await push(1, "up")).toEqual(["one", "two", "three"]);
        expect(await push(1)).toEqual(["one", "two", "three"]);

        await store.exec("DROP TRIGGER fail_notification_timestamp");
        expect(await push(1)).toEqual(["one"]);
        expect(await push(1)).toEqual([]);
        expect(await push(2)).toEqual(["one", "two"]);
    });

    test("does not repeat for a provider unlinked during another provider's delivery", async () => {
        const { data, server, settings, store } = await createRuntime("notification-unlink");
        await store.exec("UPDATE monitor SET type = 'push', push_token = 'unlink' WHERE id = 1");
        await store.exec(
            "INSERT INTO notification (id, name, user_id, config) VALUES (1, 'one', 1, ?), (2, 'two', 1, ?)",
            [JSON.stringify({ type: "one", resendInterval: 1 }), JSON.stringify({ type: "two", resendInterval: 1 })]
        );
        await store.exec(
            "INSERT INTO monitor_notification (monitor_id, notification_id, last_notification_attempt_at) VALUES (1, 1, ?), (1, 2, ?)",
            ["2026-08-07 12:00:00.000", "2026-08-07 12:00:00.000"]
        );
        await data.write(heartbeat(store, { status: DOWN }));
        server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        setSystemTime(Date.UTC(2026, 7, 7, 12, 1));
        const deliveries = [];
        Notification.send = async (_, config) => {
            deliveries.push(config.type);
            if (config.type === "one") {
                await store.exec("DELETE FROM monitor_notification WHERE monitor_id = 1 AND notification_id = 2");
            }
        };

        const response = await handleApiRequest(new Request("http://localhost/api/push/unlink?status=down"), {
            server,
            store,
            heartbeatData: data,
            settings,
            disableFrameSameOrigin: false,
        });
        expect(await response.json()).toEqual({ ok: true });
        expect(deliveries).toEqual(["one"]);
        expect(
            await store.getCell(
                "SELECT last_notification_attempt_at FROM monitor_notification WHERE notification_id = 1"
            )
        ).toBe("2026-08-07 12:01:00.000");
    });

    test("filters repeated notifications by each notification config", async () => {
        const { store } = await createRuntime("notification-cadence");
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'email', 1, ?)", [
            JSON.stringify({ type: "test", resendInterval: 30 }),
        ]);
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (2, 'api', 1, ?)", [
            JSON.stringify({ type: "test", resendInterval: 0 }),
        ]);
        await store.exec(
            "INSERT INTO monitor_notification (monitor_id, notification_id, last_notification_at, last_notification_attempt_at) VALUES (1, 1, ?, ?)",
            ["2026-08-07 12:00:00.000", "2026-08-07 12:00:00.000"]
        );
        await store.exec(
            "INSERT INTO monitor_notification (monitor_id, notification_id, last_notification_at, last_notification_attempt_at) VALUES (1, 2, ?, ?)",
            ["2026-08-07 12:00:00.000", "2026-08-07 12:00:00.000"]
        );

        const monitor = await store.findOne("monitor", "id = ?", [1]);
        const due = await Monitor.getNotificationListForResend(monitor, store, Date.parse("2026-08-07T12:30:00Z"));

        expect(due.map((notification) => notification.id)).toEqual([1]);
    });

    test("isolates writes, reads, rolling buckets, and cache ownership between two real stores", async () => {
        const first = await createRuntime("first");
        const second = await createRuntime("second");

        await first.data.write(heartbeat(first.store, { ping: 0, retries: 2, duration: 7 }));

        expect((await first.data.latest(1)).toJSON()).toMatchObject({
            monitorID: 1,
            status: UP,
            ping: 0,
            important: 1,
            retries: 2,
            duration: 7,
        });
        expect(await first.data.list(1)).toHaveLength(1);
        expect((await first.data.stats(1)).day).toMatchObject({ uptime: 1, avgPing: 0 });

        expect(await second.data.latest(1)).toBeNull();
        expect(await second.data.list(1)).toEqual([]);
        expect((await second.data.stats(1)).day).toMatchObject({ uptime: 0, avgPing: null });

        const firstCalculator = await first.data.uptime.get(1);
        const secondCalculator = await second.data.uptime.get(1);
        expect(firstCalculator).not.toBe(secondCalculator);
        expect(await first.data.uptime.get("1")).toBe(firstCalculator);
        expect(firstCalculator.minutelyUptimeDataList.length()).toBe(1);
        expect(secondCalculator.minutelyUptimeDataList.length()).toBe(0);

        second.data.reset();
        expect((await first.data.stats(1)).day.uptime).toBe(1);
        expect(first.data.operationQueues).not.toBe(second.data.operationQueues);
    });

    test("preserves status, ping, important, retry, and rolling aggregate semantics", async () => {
        const { data, store } = await createRuntime("semantics");
        const statuses = [UP, DOWN, PENDING, MAINTENANCE];

        for (const [index, status] of statuses.entries()) {
            await data.write(
                heartbeat(store, {
                    status,
                    ping: status === UP ? 0 : null,
                    important: index % 2,
                    retries: index,
                    time: store.isoDateTimeMillis(dayjs.utc("2026-08-07T12:00:00Z").add(index, "second")),
                })
            );
        }

        const list = (await data.list(1)).map((beat) => beat.toJSON());
        expect(list.map(({ status }) => status)).toEqual(statuses);
        expect(list[0].ping).toBe(0);
        expect(list[2]).toMatchObject({ important: 0, retries: 2 });
        expect((await data.stats(1)).day).toMatchObject({ uptime: 1 / 3, avgPing: 0 });
        expect((await data.uptime.get(1)).lastDailyUptimeData.maintenance).toBe(1);
    });

    test("rolls back heartbeat and stats without publishing or mutating cache on a DB error", async () => {
        const { data, store } = await createRuntime("rollback");
        await store.exec(`CREATE TRIGGER fail_daily BEFORE INSERT ON stat_daily
                          BEGIN SELECT RAISE(ABORT, 'forced stat failure'); END`);
        const model = heartbeat(store);
        let published = 0;

        await expect(
            data.write(model).then(() => {
                published++;
            })
        ).rejects.toThrow("forced stat failure");

        expect(published).toBe(0);
        expect(await store.getCell("SELECT COUNT(*) FROM heartbeat")).toBe(0);
        expect(await store.getCell("SELECT COUNT(*) FROM stat_daily")).toBe(0);
        expect(await data.list(1)).toEqual([]);
        expect((await data.stats(1)).day).toMatchObject({ uptime: 0, avgPing: null });
        expect(model.id).toBeUndefined();
    });

    test("keeps concurrent writes lossless and maintenance drain waits for the active transaction", async () => {
        const { data, store } = await createRuntime("drain");
        const coordinator = makeMaintenanceGate();
        const started = deferred();
        const release = deferred();
        const originalBegin = store.begin.bind(store);
        let holdFirstWrite = true;
        store.begin = async () => {
            const transaction = await originalBegin();
            const originalSaveModel = transaction.saveModel;
            transaction.saveModel = async (...args) => {
                if (holdFirstWrite) {
                    holdFirstWrite = false;
                    started.resolve();
                    await release.promise;
                }
                return originalSaveModel(...args);
            };
            return transaction;
        };

        const first = coordinator.run(() => data.write(heartbeat(store, { time: "2026-08-07 12:00:00.000" })));
        const second = coordinator.run(() => data.write(heartbeat(store, { time: "2026-08-07 12:00:01.000" })));
        await started.promise;

        let snapshotStarted = false;
        const maintenance = coordinator.maintain(() => {
            snapshotStarted = true;
        });
        await Bun.sleep(0);
        expect(snapshotStarted).toBe(false);

        release.resolve();
        await Promise.all([first, second, maintenance]);
        expect(snapshotStarted).toBe(true);
        expect(await data.list(1)).toHaveLength(2);
        expect((await data.stats(1)).day).toMatchObject({ uptime: 1, avgPing: 0 });
        expect((await data.uptime.get(1)).lastUptimeData.up).toBe(2);
    });

    test("keeps important pagination and clear operations isolated by user", async () => {
        const { data, store } = await createRuntime("ownership");
        await store.exec("INSERT INTO user (id, username, active) VALUES (2, 'other-owner', 1)");
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, active, interval, type) VALUES (2, 'other', 2, 1, 60, 'manual')"
        );
        await data.write(heartbeat(store));
        await data.write(heartbeat(store, { monitor_id: 2, msg: "foreign" }));

        expect(await data.importantCount(1)).toBe(1);
        expect(await data.importantCount(2)).toBe(1);
        expect((await data.importantPage(1, null, 0, 10)).map((beat) => beat.monitor_id)).toEqual([1]);
        expect((await data.importantPage(2, null, 0, 10)).map((beat) => beat.monitor_id)).toEqual([2]);

        await expect(data.clearEvents(1, 2)).rejects.toThrow("You do not own this monitor.");
        expect((await data.latest(2)).important).toBe(1);
        await expect(data.clearMonitor(1, 2)).rejects.toThrow("You do not own this monitor.");
        expect(await data.latest(2)).not.toBeNull();

        const handlers = {};
        const runtime = ManagedRuntime.make(Sqlite.layerFromStore(store));
        chartSocketHandler(
            {
                userID: 1,
                on: (event, handler) => {
                    handlers[event] = handler;
                },
            },
            runtime,
            data
        );
        let chartResponse;
        await handlers.getMonitorChartData(2, 24, (response) => {
            chartResponse = response;
        });
        expect(chartResponse).toMatchObject({ ok: false, msg: "You do not own this monitor." });
        await handlers.getMonitorChartData(1, 24, (response) => {
            chartResponse = response;
        });
        expect(chartResponse.ok).toBe(true);
        const uptime = spyOn(data.uptime, "get");
        const query = spyOn(store, "getAll");
        for (const [id, period, msg] of [
            [{ toString: null, valueOf: null }, 24, "Invalid arguments."],
            [[1], 24, "Invalid arguments."],
            [1, {}, "Invalid arguments."],
            [1, null, "Invalid period."],
        ]) {
            await handlers.getMonitorChartData(id, period, (response) => {
                chartResponse = response;
            });
            expect(chartResponse).toEqual({ ok: false, msg });
        }
        expect(query).not.toHaveBeenCalled();
        await handlers.getMonitorChartData(null, 24, (response) => {
            chartResponse = response;
        });
        expect(chartResponse).toEqual({ ok: false, msg: "You do not own this monitor." });
        expect(uptime).not.toHaveBeenCalled();
        await handlers.getMonitorChartData("1", "24", (response) => {
            chartResponse = response;
        });
        expect(chartResponse.ok).toBe(true);
        query.mockRestore();
        uptime.mockRestore();
        await runtime.dispose();

        await data.clearAll(1);
        expect(await data.latest(1)).toBeNull();
        expect(await data.latest(2)).not.toBeNull();
    });

    test("clear socket acknowledgements follow stop, clear, restart and the list emission", async () => {
        const { data, store } = await createRuntime("clear-socket");
        const handlers = {};
        const emitted = [];
        const trace = [];
        const socket = {
            userID: 1,
            emit: (...args) => emitted.push(args),
            on: (event, handler) => {
                handlers[event] = handler;
            },
        };
        for (const method of ["clearEvents", "clearMonitor", "clearAll"]) {
            const original = data[method].bind(data);
            data[method] = async (...args) => {
                const result = await original(...args);
                trace.push(`clear:${method}`);
                return result;
            };
        }
        const monitor = {
            id: 1,
            user_id: 1,
            active: 1,
            stop: async () => {
                trace.push("stop");
            },
        };
        const io = {
            to: () => ({
                emit: (...args) => {
                    trace.push(`emit:${args[0]}`);
                    emitted.push(args);
                },
            }),
        };
        clearSocketHandler(socket, makeRepositories(store), data, io, {
            loaded: async () => [monitor],
            start: async (userID, monitorID) => {
                trace.push(`restart:${userID}:${monitorID}`);
            },
        });
        const ack = (event) => (result) => trace.push(`ack:${event}:${JSON.stringify(result)}`);

        await data.write(heartbeat(store, { msg: "event" }));
        await handlers.clearEvents(1, ack("clearEvents"));
        expect(trace).toEqual(["clear:clearEvents", 'ack:clearEvents:{"ok":true}']);
        expect((await data.latest(1)).toJSON()).toMatchObject({ msg: "", important: 0 });

        trace.length = 0;
        await data.write(heartbeat(store, { msg: "heartbeat" }));
        await handlers.clearHeartbeats(1, ack("clearHeartbeats"));
        expect(trace).toEqual([
            "stop",
            "clear:clearMonitor",
            "restart:1:1",
            "emit:heartbeatList",
            'ack:clearHeartbeats:{"ok":true}',
        ]);
        expect(await data.list(1)).toEqual([]);
        expect(emitted).toContainEqual(["heartbeatList", 1, [], true]);

        trace.length = 0;
        await data.write(heartbeat(store, { msg: "statistics" }));
        await handlers.clearStatistics(ack("clearStatistics"));
        expect(trace).toEqual(["stop", "clear:clearAll", "restart:1:1", 'ack:clearStatistics:{"ok":true}']);
        expect(await data.list(1)).toEqual([]);
    });

    test("keeps monitor tag and important-heartbeat socket contracts", async () => {
        const { data, directory, server, settings, store } = await createRuntime("monitor-socket");
        const handlers = {};
        const socket = {
            userID: 1,
            on: (event, handler) => {
                handlers[event] = handler;
            },
        };
        server.sendUpdateMonitorIntoList = async () => {};
        monitorSocketHandler(
            socket,
            store,
            makeRepositories(store),
            server,
            settings,
            data,
            directory,
            fakeMonitorLifecycle(store, async () => {})
        );
        tagSocketHandler(socket, makeRepositories(store), server);

        await data.write(heartbeat(store, { msg: "important-event", time: store.isoDateTimeMillis(dayjs.utc()) }));
        let response;
        await handlers.addTag({ name: "production", color: "#123456" }, (result) => {
            response = result;
        });
        expect(response.ok).toBe(true);
        const tagID = response.tag.id;

        await handlers.addMonitorTag(tagID, 1, "primary", (result) => {
            response = result;
        });
        expect(response).toEqual({ ok: true, msg: "successAdded", msgi18n: true });

        await handlers.getTags((result) => {
            response = result;
        });
        expect(response).toMatchObject({ ok: true, tags: [{ id: tagID, name: "production", color: "#123456" }] });

        await handlers.editTag({ id: tagID, name: "critical", color: "#654321" }, (result) => {
            response = result;
        });
        expect(response).toMatchObject({ ok: true, tag: { id: tagID, name: "critical", color: "#654321" } });

        await handlers.editMonitorTag(tagID, 1, "primary-edited", (result) => {
            response = result;
        });
        expect(response).toEqual({ ok: true, msg: "successEdited", msgi18n: true });
        expect(
            await store.getCell("SELECT value FROM monitor_tag WHERE tag_id = ? AND monitor_id = ?", [tagID, 1])
        ).toBe("primary-edited");

        await handlers.getMonitorBeats(1, 24, (result) => {
            response = result;
        });
        expect(response).toMatchObject({ ok: true });
        expect(response.data.map((beat) => beat.msg)).toEqual(["important-event"]);

        await handlers.monitorImportantHeartbeatListCount(1, (result) => {
            response = result;
        });
        expect(response).toEqual({ ok: true, count: 1 });

        await handlers.monitorImportantHeartbeatListPaged(1, 0, 10, (result) => {
            response = result;
        });
        expect(response.ok).toBe(true);
        expect(response.data.map((beat) => beat.msg)).toEqual(["important-event"]);

        await handlers.deleteMonitorTag(tagID, 1, "primary-edited", (result) => {
            response = result;
        });
        expect(response).toEqual({ ok: true, msg: "successDeleted", msgi18n: true });

        await handlers.deleteTag(tagID, (result) => {
            response = result;
        });
        expect(response).toEqual({ ok: true, msg: "successDeleted", msgi18n: true });
        expect(await store.getCell("SELECT COUNT(*) FROM tag WHERE id = ?", [tagID])).toBe(0);
    });

    test("filters recent heartbeat reads by the authenticated owner", async () => {
        const { data, store } = await createRuntime("recent-owner");
        await store.exec("INSERT INTO user (id, username, active) VALUES (2, 'foreign-owner', 1)");
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, active, interval, type) VALUES (2, 'foreign', 2, 1, 60, 'manual')"
        );
        await data.write(heartbeat(store, { msg: "owner-secret", time: store.isoDateTimeMillis(dayjs.utc()) }));
        await data.write(
            heartbeat(store, { monitor_id: 2, msg: "foreign-secret", time: store.isoDateTimeMillis(dayjs.utc()) })
        );

        expect((await data.recentForOwner(1, 1, 24)).map((beat) => beat.msg)).toEqual(["owner-secret"]);
        expect(await data.recentForOwner(2, 1, 24)).toEqual([]);
        expect((await data.recentForOwner(2, 2, 24)).map((beat) => beat.msg)).toEqual(["foreign-secret"]);
    });

    test("serializes concurrent push transitions and time-based resends without duplicate notifications", async () => {
        const { data, server, settings, store } = await createRuntime("push-race");
        await store.exec("UPDATE monitor SET type = 'push', push_token = 'race-token', maxretries = 0 WHERE id = 1");
        await data.write(heartbeat(store, { important: 0 }));
        const notifications = [];
        Monitor.sendNotification = async (...args) => {
            notifications.push(args);
            const [isFirstBeat, monitor, model, notificationStore, , notificationsToSend] = args;
            const list = notificationsToSend ?? ((await Monitor.getNotificationList(monitor, notificationStore)) || []);
            if (!(isFirstBeat && model.status !== DOWN)) {
                for (const notification of list) {
                    await Monitor.recordNotificationAttempt(notification, notificationStore, model.time, model.time);
                }
            }
            return { attempted: true, sent: true };
        };
        const io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        server.io = io;
        const context = { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false };

        const responses = await Promise.all(
            [1, 2].map((request) =>
                handleApiRequest(
                    new Request(`http://localhost/api/push/race-token?status=down&msg=down-${request}`),
                    context
                )
            )
        );
        expect(await Promise.all(responses.map((response) => response.json()))).toEqual([{ ok: true }, { ok: true }]);
        const raceBeats = await data.list(1);
        expect(raceBeats.slice(1).map((beat) => [beat.status, beat.important])).toEqual([
            [DOWN, 1],
            [DOWN, 0],
        ]);
        expect(notifications).toHaveLength(1);

        await store.exec("DELETE FROM heartbeat");
        data.reset();
        notifications.length = 0;
        await store.exec("UPDATE monitor SET maxretries = 2 WHERE id = 1");
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'push', 1, ?)", [
            JSON.stringify({ type: "test", resendInterval: 10 }),
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        await data.write(heartbeat(store, { important: 0 }));
        const retryResponses = await Promise.all(
            Array.from({ length: 5 }, (_, request) =>
                handleApiRequest(
                    new Request(`http://localhost/api/push/race-token?status=down&msg=retry-${request}`),
                    context
                )
            )
        );
        expect((await Promise.all(retryResponses.map((response) => response.json()))).every(({ ok }) => ok)).toBe(true);
        const retryBeats = (await data.list(1)).slice(1);
        expect(retryBeats.map((beat) => [beat.status, beat.retries, beat.downCount])).toEqual([
            [PENDING, 1, 0],
            [PENDING, 2, 0],
            [DOWN, 3, 0],
            [DOWN, 4, 0],
            [DOWN, 5, 0],
        ]);
        expect(notifications).toHaveLength(1);

        await store.exec(
            "UPDATE monitor_notification SET last_notification_at = datetime('now', '-11 minutes'), last_notification_attempt_at = datetime('now', '-11 minutes') WHERE monitor_id = 1 AND notification_id = 1"
        );
        await handleApiRequest(
            new Request("http://localhost/api/push/race-token?status=down&msg=retry-after-interval"),
            context
        );
        expect(notifications).toHaveLength(2);
    });

    test("records push notification timestamps on the monitor/notification relation", async () => {
        const { data, server, settings, store } = await createRuntime("push-notification-state");
        await store.exec("UPDATE monitor SET type = 'push', push_token = 'state-token', maxretries = 0 WHERE id = 1");
        await store.exec(
            "UPDATE monitor SET kafka_producer_brokers = '[]', rabbitmq_nodes = '[]', conditions = '[]' WHERE id = 1"
        );
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'push', 1, ?)", [
            JSON.stringify({ type: "test", resendInterval: 10 }),
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        await data.write(heartbeat(store, { status: UP }));

        Notification.send = async () => "sent";
        server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        const context = { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false };

        const response = await handleApiRequest(
            new Request("http://localhost/api/push/state-token?status=down&msg=state-check"),
            context
        );
        expect(await response.json()).toEqual({ ok: true });

        const state = await store.getRow(
            "SELECT last_notification_at, last_notification_attempt_at FROM monitor_notification WHERE monitor_id = 1 AND notification_id = 1"
        );
        expect(state.last_notification_at).not.toBeNull();
        expect(state.last_notification_attempt_at).toBe((await data.latest(1)).time);
    });

    test("keeps resend attempts per monitor and provider across restart, recovery, maintenance, and pause", async () => {
        const { data, directory, server, settings, store } = await createRuntime("push-resend-contract");
        await store.exec("UPDATE monitor SET type = 'push', push_token = 'first' WHERE id = 1");
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, type, push_token) VALUES (2, 'second', 1, 'push', 'second')"
        );
        await store.exec(
            "INSERT INTO notification (id, name, user_id, config) VALUES (1, 'fast', 1, ?), (2, 'slow', 1, ?)",
            [JSON.stringify({ type: "fast", resendInterval: 2 }), JSON.stringify({ type: "slow", resendInterval: 5 })]
        );
        await store.exec(
            "INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1), (1, 2), (2, 1)"
        );
        server.io = { rooms: new Map(), to: () => ({ emit: () => {} }) };
        const context = { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false };
        const deliveries = [];
        let failFast = true;
        Notification.send = async (_, config, _message, monitor, beat) => {
            deliveries.push([monitor.id, config.type, beat.status]);
            if (failFast && monitor.id === 1 && config.type === "fast") {
                throw new Error("synthetic delivery failure");
            }
        };
        function clock(minutes) {
            setSystemTime(Date.UTC(2026, 7, 7, 12, 0) + minutes * 60_000);
        }
        async function push(token, status = "down", accepted = true) {
            const response = await handleApiRequest(
                new Request(`http://localhost/api/push/${token}?status=${status}`),
                context
            );
            expect(response.ok).toBe(accepted);
            return deliveries.splice(0).sort();
        }

        clock(0);
        expect(await push("first")).toEqual([
            [1, "fast", DOWN],
            [1, "slow", DOWN],
        ]);
        expect(
            await store.getRow(
                "SELECT last_notification_at, last_notification_attempt_at FROM monitor_notification WHERE monitor_id = 1 AND notification_id = 1"
            )
        ).toMatchObject({ last_notification_at: null, last_notification_attempt_at: "2026-08-07 12:00:00.000" });
        clock(1);
        expect(await push("first")).toEqual([]);
        expect(await push("second")).toEqual([[2, "fast", DOWN]]);

        await store.close();
        await store.connect({
            sqlitePath: path.join(directory, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        context.heartbeatData = new HeartbeatDataPlane(store);
        expect(await push("first")).toEqual([]);
        failFast = false;
        clock(2);
        expect(await push("first")).toEqual([[1, "fast", DOWN]]);
        expect(await push("second")).toEqual([]);

        clock(1.5);
        expect(await push("first")).toEqual([[1, "fast", DOWN]]);
        expect(await push("first")).toEqual([]);
        clock(5);
        expect(await push("first")).toEqual([
            [1, "fast", DOWN],
            [1, "slow", DOWN],
        ]);
        expect(await push("first", "up")).toEqual([
            [1, "fast", UP],
            [1, "slow", UP],
        ]);
        expect(await push("first")).toEqual([
            [1, "fast", DOWN],
            [1, "slow", DOWN],
        ]);
        expect(await push("first")).toEqual([]);

        clock(10);
        Monitor.isUnderMaintenance = async () => true;
        expect(await push("first")).toEqual([]);
        Monitor.isUnderMaintenance = async () => false;
        expect(await push("first")).toEqual([
            [1, "fast", DOWN],
            [1, "slow", DOWN],
        ]);
        await store.exec("UPDATE monitor SET active = 0 WHERE id = 1");
        clock(15);
        expect(await push("first", "down", false)).toEqual([]);
        await store.exec("UPDATE monitor SET active = 1 WHERE id = 1");
        expect(await push("first")).toEqual([
            [1, "fast", DOWN],
            [1, "slow", DOWN],
        ]);
    });

    test("publishes concurrent push transitions in commit order and never publishes a failed commit", async () => {
        const { data, server, settings, store } = await createRuntime("push-publication-order");
        await store.exec("UPDATE monitor SET type = 'push', push_token = 'ordered-token', maxretries = 0 WHERE id = 1");
        await data.write(heartbeat(store, { important: 0 }));

        const downNotificationStarted = deferred();
        const releaseDownNotification = deferred();
        const notificationStatuses = [];
        const socketStatuses = [];
        Monitor.sendNotification = async (_isFirstBeat, _monitor, model) => {
            if (model.status === DOWN) {
                downNotificationStarted.resolve();
                await releaseDownNotification.promise;
            }
            notificationStatuses.push(model.status);
            return { attempted: true, sent: true };
        };
        const io = {
            rooms: new Map(),
            to: () => ({
                emit: (event, payload) => {
                    if (event === "heartbeat") {
                        socketStatuses.push(payload.status);
                    }
                },
            }),
        };
        server.io = io;
        const context = { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false };
        const coordinator = makeMaintenanceGate();

        const down = coordinator.run(() =>
            handleApiRequest(
                new Request("http://localhost/api/push/ordered-token?status=down&msg=ordered-down"),
                context
            )
        );
        await downNotificationStarted.promise;
        const up = coordinator.run(() =>
            handleApiRequest(new Request("http://localhost/api/push/ordered-token?status=up&msg=ordered-up"), context)
        );
        await Bun.sleep(20);

        expect((await data.latest(1)).status).toBe(DOWN);
        expect(notificationStatuses).toEqual([]);
        expect(socketStatuses).toEqual([]);
        let maintenanceStarted = false;
        const maintenance = coordinator.maintain(() => {
            maintenanceStarted = true;
        });
        await Bun.sleep(0);
        expect(maintenanceStarted).toBe(false);

        releaseDownNotification.resolve();
        const responses = await Promise.all([down, up]);
        await maintenance;
        expect(maintenanceStarted).toBe(true);
        expect(await Promise.all(responses.map((response) => response.json()))).toEqual([{ ok: true }, { ok: true }]);
        expect(notificationStatuses).toEqual([DOWN, UP]);
        expect(socketStatuses).toEqual([DOWN, UP]);
        expect((await data.latest(1)).status).toBe(UP);
        expect((await data.uptime.get(1)).lastUptimeData).toMatchObject({ up: 2, down: 1 });

        await store.exec(`CREATE TRIGGER fail_ordered_push BEFORE INSERT ON stat_daily
                          BEGIN SELECT RAISE(ABORT, 'forced ordered push failure'); END`);
        notificationStatuses.length = 0;
        socketStatuses.length = 0;
        const failed = await handleApiRequest(
            new Request("http://localhost/api/push/ordered-token?status=down&msg=must-not-publish"),
            context
        );
        expect(await failed.json()).toMatchObject({ ok: false, msg: "forced ordered push failure" });
        expect(notificationStatuses).toEqual([]);
        expect(socketStatuses).toEqual([]);
        expect((await data.latest(1)).status).toBe(UP);
    });

    test("keeps retrying after all notification providers fail", async () => {
        const { server, store } = await createRuntime("notification-failure");
        await store.exec("UPDATE monitor SET kafka_producer_brokers = '[]', rabbitmq_nodes = '[]' WHERE id = 1");
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'broken', 1, ?)", [
            JSON.stringify({ type: "test" }),
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        server.maintenanceList = {};
        server.getTimezone = async () => "UTC";
        server.getTimezoneOffset = () => "+00:00";
        Notification.send = async () => {
            throw new Error("provider unavailable");
        };

        const monitor = await store.findOne("monitor", "id = ?", [1]);
        const result = await Monitor.sendNotification(
            false,
            monitor,
            heartbeat(store, { status: DOWN }),
            store,
            server
        );

        expect(result).toEqual({ attempted: true, sent: false });
        expect(await store.getCell("SELECT last_notification_at FROM monitor_notification WHERE id = 1")).toBeNull();
        expect(
            await store.getCell("SELECT last_notification_attempt_at FROM monitor_notification WHERE id = 1")
        ).not.toBeNull();
    });

    test("a notification config that is not JSON does not reach the log", async () => {
        const { server, store } = await createRuntime("notification-config");
        await store.exec("UPDATE monitor SET kafka_producer_brokers = '[]', rabbitmq_nodes = '[]' WHERE id = 1");
        server.maintenanceList = {};
        server.getTimezone = async () => "UTC";
        server.getTimezoneOffset = () => "+00:00";
        const monitor = await store.findOne("monitor", "id = ?", [1]);
        await store.exec(
            "INSERT INTO notification (id, name, user_id, config) VALUES (1, 'First', 1, 'walrus99 quokka')"
        );
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        const list = await Monitor.getNotificationList(monitor, store);
        const logged = spyOn(log, "error").mockImplementation(() => {});
        try {
            const down = heartbeat(store, { status: DOWN });
            const result = await Monitor.sendNotification(false, monitor, down, store, server);
            expect(result).toEqual({ attempted: true, sent: false });
            await monitor.sendCertNotificationByTargetDays("shop.test", "server", 5, 7, list, {}, store);
            const text = Bun.inspect(logged.mock.calls);
            expect(text).toContain("Cannot send notification to First");
            expect(text).toContain("Cannot send cert notification to First");
            expect(text.match(/JSON Parse error/g)).toHaveLength(2);
            expect(text).not.toMatch(/walrus99|quokka/);
        } finally {
            logged.mockRestore();
        }
    });

    test("revalidates a push scheduler timeout behind a concurrent API heartbeat", async () => {
        const { data, server, settings, store } = await createRuntime("push-scheduler-revalidate");
        await store.exec(
            "UPDATE monitor SET type = 'push', push_token = 'scheduler-token', interval = 60, maxretries = 0 WHERE id = 1"
        );
        await data.write(
            heartbeat(store, {
                important: 0,
                time: store.isoDateTimeMillis(dayjs.utc().subtract(5, "minute")),
            })
        );

        const schedulerPaused = deferred();
        const resumeScheduler = deferred();
        let maintenanceCalls = 0;
        Monitor.isUnderMaintenance = async () => {
            maintenanceCalls++;
            if (maintenanceCalls === 1) {
                schedulerPaused.resolve();
                await resumeScheduler.promise;
            }
            return false;
        };
        const notifications = [];
        const socketStatuses = [];
        Monitor.sendNotification = async (_isFirstBeat, _monitor, model) => {
            notifications.push(model.status);
            return { attempted: true, sent: true };
        };
        const io = {
            rooms: new Map(),
            to: () => ({
                emit: (event, payload) => {
                    if (event === "heartbeat") {
                        socketStatuses.push(payload.status);
                    }
                },
            }),
        };
        server.io = io;
        server.sendMaintenanceListByUserID = async () => {};
        const monitor = await store.load("monitor", 1);
        let scheduled;
        monitor.scheduleHeartbeat = (callback, delay) => {
            scheduled = { callback, delay };
        };
        await monitor.start(io, data, server);
        scheduled.callback();
        await schedulerPaused.promise;

        const pushed = await handleApiRequest(
            new Request("http://localhost/api/push/scheduler-token?status=up&msg=fresh-api-beat"),
            { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false }
        );
        expect(await pushed.json()).toEqual({ ok: true });
        resumeScheduler.resolve();
        await monitor.activeHeartbeat;

        expect((await data.list(1)).map((model) => model.status)).toEqual([UP, UP]);
        expect((await data.latest(1)).msg).toBe("fresh-api-beat");
        expect(notifications).toEqual([]);
        expect(socketStatuses).toEqual([UP]);
    });

    test("writes one DOWN when a push scheduler timeout remains stale", async () => {
        const { data, server: runtimeServer, store } = await createRuntime("push-scheduler-timeout");
        await store.exec("UPDATE monitor SET type = 'push', interval = 60, maxretries = 0 WHERE id = 1");
        await data.write(
            heartbeat(store, {
                important: 0,
                time: store.isoDateTimeMillis(dayjs.utc().subtract(5, "minute")),
            })
        );

        const notifications = [];
        const socketStatuses = [];
        Monitor.sendNotification = async (_isFirstBeat, _monitor, model) => {
            notifications.push(model.status);
            return { attempted: true, sent: true };
        };
        const io = {
            rooms: new Map(),
            to: () => ({
                emit: (event, payload) => {
                    if (event === "heartbeat") {
                        socketStatuses.push(payload.status);
                    }
                },
            }),
        };
        runtimeServer.sendMaintenanceListByUserID = async () => {};
        const monitor = await store.load("monitor", 1);
        let scheduled;
        monitor.scheduleHeartbeat = (callback, delay) => {
            scheduled = { callback, delay };
        };
        await monitor.start(io, data, runtimeServer);
        scheduled.callback();
        await monitor.activeHeartbeat;

        expect((await data.list(1)).map((model) => model.status)).toEqual([UP, DOWN]);
        expect(notifications).toEqual([DOWN]);
        expect(socketStatuses).toEqual([DOWN]);
    });

    test("a silent push monitor under maintenance is not reported as down", async () => {
        const { data, server: runtimeServer, store } = await createRuntime("push-scheduler-maintenance");
        await store.exec("UPDATE monitor SET type = 'push', interval = 60, maxretries = 0 WHERE id = 1");
        await data.write(
            heartbeat(store, {
                important: 0,
                time: store.isoDateTimeMillis(dayjs.utc().subtract(5, "minute")),
            })
        );

        const notifications = [];
        const socketStatuses = [];
        Monitor.sendNotification = async (_isFirstBeat, _monitor, model) => {
            notifications.push(model.status);
            return { attempted: true, sent: true };
        };
        const io = {
            rooms: new Map(),
            to: () => ({
                emit: (event, payload) => {
                    if (event === "heartbeat") {
                        socketStatuses.push(payload.status);
                    }
                },
            }),
        };
        runtimeServer.sendMaintenanceListByUserID = async () => {};
        Monitor.isUnderMaintenance = async () => true;
        const monitor = await store.load("monitor", 1);
        let scheduled;
        monitor.scheduleHeartbeat = (callback, delay) => {
            scheduled = { callback, delay };
        };
        await monitor.start(io, data, runtimeServer);
        scheduled.callback();
        await monitor.activeHeartbeat;

        expect((await data.list(1)).map((model) => model.status)).toEqual([UP, MAINTENANCE]);
        expect(notifications).toEqual([]);
        expect(socketStatuses).toEqual([MAINTENANCE]);
    });

    test("pins an active calculator across LRU churn and queued writes", async () => {
        const { store } = await createRuntime("uptime-pin");
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, active, interval, type) VALUES (2, 'churn', 1, 1, 60, 'manual')"
        );
        const data = new HeartbeatDataPlane(store, { maxCalculators: 1 });
        const firstWriteStarted = deferred();
        const releaseFirstWrite = deferred();
        const originalBegin = store.begin.bind(store);
        let holdFirstWrite = true;
        store.begin = async () => {
            if (holdFirstWrite) {
                holdFirstWrite = false;
                firstWriteStarted.resolve();
                await releaseFirstWrite.promise;
            }
            return originalBegin();
        };

        const first = data.write(heartbeat(store, { time: "2026-08-07 12:00:00.000" }));
        await firstWriteStarted.promise;
        const activeCalculator = await data.uptime.get(1);
        await data.uptime.get(2);
        await data.stats(1);
        expect(await data.uptime.get(1)).toBe(activeCalculator);
        expect([...data.uptime.list.keys()]).toEqual(["1"]);

        const second = data.write(heartbeat(store, { time: "2026-08-07 12:00:01.000" }));
        releaseFirstWrite.resolve();
        await Promise.all([first, second]);

        expect(await store.getCell("SELECT COUNT(*) FROM heartbeat WHERE monitor_id = 1")).toBe(2);
        expect(await store.getCell("SELECT up FROM stat_minutely WHERE monitor_id = 1")).toBe(2);
        expect((await data.uptime.get(1)).lastUptimeData.up).toBe(2);
        expect(data.uptime.list.size).toBeLessThanOrEqual(1);
    });

    test("does not allocate uptime buckets for read-only requests and bounds the registry", async () => {
        const { data, store } = await createRuntime("read-only", dayjs.utc());
        const empty = await data.uptime.get(1);
        for (let i = 0; i < 20; i++) {
            await data.stats(1);
            empty.getKey(dayjs.utc(), "day");
            empty.getKey(dayjs.utc(), "hour");
            empty.getKey(dayjs.utc(), "minute");
            empty.getDataArray(24, "hour");
            empty.getDataArray(1440, "minute");
        }
        expect([
            empty.minutelyUptimeDataList.length(),
            empty.hourlyUptimeDataList.length(),
            empty.dailyUptimeDataList.length(),
        ]).toEqual([0, 0, 0]);

        const bounded = new HeartbeatDataPlane(store, { maxCalculators: 2 });
        await bounded.uptime.get(1);
        await bounded.uptime.get(2);
        await bounded.uptime.get(3);
        expect([...bounded.uptime.list.keys()]).toEqual(["2", "3"]);
    });

    test("emits certificates, tags, maintenance, and notifications from the injected store", async () => {
        const first = await createRuntime("emission-first");
        const second = await createRuntime("emission-second");
        for (const [runtime, suffix, maintenance] of [
            [first, "first", true],
            [second, "second", false],
        ]) {
            await runtime.store.exec(
                "UPDATE monitor SET kafka_producer_brokers = '[]', rabbitmq_nodes = '[]' WHERE id = 1"
            );
            await runtime.store.exec("INSERT INTO monitor_tls_info (monitor_id, info_json) VALUES (1, ?)", [
                JSON.stringify({ certInfo: suffix }),
            ]);
            await runtime.store.exec("INSERT INTO tag (id, name, color) VALUES (1, ?, ?)", [
                `${suffix}-tag`,
                maintenance ? "#111111" : "#222222",
            ]);
            await runtime.store.exec("INSERT INTO monitor_tag (monitor_id, tag_id, value) VALUES (1, 1, ?)", [suffix]);
            await runtime.store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, ?, 1, ?)", [
                `${suffix}-notification`,
                JSON.stringify({ type: "test" }),
            ]);
            await runtime.store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
            if (maintenance) {
                await runtime.store.exec(
                    "INSERT INTO maintenance (id, title, description, user_id, active, strategy) VALUES (1, 'first', '', 1, 1, 'manual')"
                );
                await runtime.store.exec("INSERT INTO monitor_maintenance (monitor_id, maintenance_id) VALUES (1, 1)");
            }
        }

        const firstSettings = first.settings;
        const secondSettings = second.settings;
        const firstServer = first.server;
        const secondServer = second.server;
        firstServer.maintenanceList = { 1: { isUnderMaintenance: async () => true } };
        secondServer.maintenanceList = {};
        firstServer.getTimezone = secondServer.getTimezone = async () => "UTC";
        firstServer.getTimezoneOffset = secondServer.getTimezoneOffset = () => "+00:00";
        const sent = [];
        Notification.send = async (_registry, _config, _msg, monitorJSON) => sent.push(monitorJSON);

        try {
            const firstEvents = [];
            const secondEvents = [];
            const io = (events) => ({
                rooms: new Map([[1, new Set(["client"])]]),
                to: () => ({ emit: (...args) => events.push(args) }),
            });
            await Monitor.sendStats(first.data, io(firstEvents), 1, 1, firstSettings);
            await Monitor.sendStats(second.data, io(secondEvents), 1, 1, secondSettings);
            expect(firstEvents).toContainEqual(["certInfo", 1, JSON.stringify({ certInfo: "first" })]);
            expect(secondEvents).toContainEqual(["certInfo", 1, JSON.stringify({ certInfo: "second" })]);

            const firstMonitor = await first.store.findOne("monitor", "id = ?", [1]);
            const secondMonitor = await second.store.findOne("monitor", "id = ?", [1]);
            await Monitor.sendNotification(
                false,
                firstMonitor,
                heartbeat(first.store, { status: DOWN }),
                first.store,
                firstServer
            );
            await Monitor.sendNotification(
                false,
                secondMonitor,
                heartbeat(second.store, { status: DOWN }),
                second.store,
                secondServer
            );
            expect(sent.map((monitor) => [monitor.tags[0].name, monitor.maintenance])).toEqual([
                ["first-tag", true],
                ["second-tag", false],
            ]);
            expect(sent.map((monitor) => Object.keys(monitor.notificationIDList))).toEqual([["1"], ["1"]]);
        } finally {
            await firstSettings.dispose();
            await secondSettings.dispose();
        }
    });

    test("restores the exact running set when stopping or clearing fails", async () => {
        const restarted = [];
        const first = { id: 1, active: 1, stop: async () => {} };
        const second = { id: 2, active: true, stop: async () => Promise.reject(new Error("stop failed")) };
        const inactive = { id: 3, active: 0, stop: async () => Promise.reject(new Error("unexpected stop")) };

        await expect(
            clearStopped(
                [first, second, inactive],
                async () => {},
                async ({ id }) => restarted.push(id)
            )
        ).rejects.toThrow("stop failed");
        expect(restarted.sort()).toEqual([1, 2]);

        restarted.length = 0;
        second.stop = async () => {};
        await expect(
            clearStopped(
                [first, second, inactive],
                async () => Promise.reject(new Error("clear failed")),
                async ({ id }) => restarted.push(id)
            )
        ).rejects.toThrow("clear failed");
        expect(restarted.sort()).toEqual([1, 2]);
    });

    test("drains a racing write before clear and gates the next write until restore", async () => {
        const { data, store } = await createRuntime("clear-race");
        const coordinator = makeMaintenanceGate();
        const started = deferred();
        const release = deferred();
        const events = [];
        const originalBegin = store.begin.bind(store);
        let hold = true;
        store.begin = async () => {
            const transaction = await originalBegin();
            const originalSaveModel = transaction.saveModel;
            transaction.saveModel = async (...args) => {
                if (hold) {
                    hold = false;
                    events.push("write-start");
                    started.resolve();
                    await release.promise;
                }
                return originalSaveModel(...args);
            };
            return transaction;
        };
        const running = {
            id: 1,
            active: 1,
            stop: async () => events.push("stop"),
        };

        const firstWrite = coordinator.run(() => data.write(heartbeat(store, { msg: "before-clear" })));
        await started.promise;
        const clear = coordinator.maintain(() =>
            clearStopped(
                [running],
                async () => {
                    events.push("clear");
                    await data.clearMonitor(1, 1);
                },
                async () => events.push("restart")
            )
        );
        const nextWrite = coordinator.run(() => data.write(heartbeat(store, { msg: "after-clear" })));
        await Bun.sleep(0);
        expect(events).toEqual(["write-start"]);

        release.resolve();
        await Promise.all([firstWrite, clear, nextWrite]);
        expect(events).toEqual(["write-start", "stop", "clear", "restart"]);
        expect((await data.list(1)).map((beat) => beat.msg)).toEqual(["after-clear"]);
    });

    test("keeps push retry, upside-down, live heartbeat, list, and stats payloads compatible", async () => {
        const { data, server, settings, store } = await createRuntime("payloads");
        await store.exec("UPDATE monitor SET push_token = 'retry-token', maxretries = 2 WHERE id = 1");
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, active, interval, type, push_token, upside_down) VALUES (2, 'upside-down', 1, 1, 60, 'push', 'flip-token', 1)"
        );
        const emitted = [];
        const io = {
            rooms: new Map(),
            to: () => ({ emit: (...args) => emitted.push(args) }),
        };
        server.io = io;

        const pendingResponse = await handleApiRequest(
            new Request("http://localhost/api/push/retry-token?status=down&ping=0&msg=retry"),
            { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false }
        );
        expect(await pendingResponse.json()).toEqual({ ok: true });
        expect((await data.latest(1)).toJSON()).toMatchObject({
            status: PENDING,
            ping: 0,
            msg: "retry",
            important: 1,
            retries: 1,
        });

        const flippedResponse = await handleApiRequest(
            new Request("http://localhost/api/push/flip-token?status=down&ping=0"),
            { server, store, heartbeatData: data, settings, disableFrameSameOrigin: false }
        );
        expect(await flippedResponse.json()).toEqual({ ok: true });
        expect((await data.latest(2)).toJSON()).toMatchObject({ status: UP, ping: 0, retries: 0 });
        expect(emitted.filter(([event]) => event === "heartbeat")).toHaveLength(2);

        const socketEvents = [];
        await sendHeartbeatList(data, io, { userID: 1, emit: (...args) => socketEvents.push(args) }, 1);
        expect(socketEvents).toEqual([
            [
                "heartbeatList",
                1,
                [expect.objectContaining({ monitorID: 1, status: PENDING, ping: 0, retries: 1 })],
                false,
            ],
        ]);

        const originalCert = Monitor.sendCertInfo;
        const originalDomain = Monitor.sendDomainInfo;
        Monitor.sendCertInfo = async () => {};
        Monitor.sendDomainInfo = async () => {};
        const stats = spyOn(data, "stats");
        try {
            await Monitor.sendStats(data, io, 1, 1, settings);
            expect(stats).not.toHaveBeenCalled();
            io.rooms.set(1, new Set(["client"]));
            await Monitor.sendStats(data, io, 1, 1, settings);
            await Monitor.sendStats(data, io, 2, 1, settings);
        } finally {
            Monitor.sendCertInfo = originalCert;
            Monitor.sendDomainInfo = originalDomain;
        }
        expect(emitted).toContainEqual(["avgPing", 1, null]);
        expect(emitted).toContainEqual(["avgPing", 2, 0]);
        expect(emitted).toContainEqual(["uptime", 1, 24, 0]);
        expect(emitted).toContainEqual(["uptime", 1, 720, 0]);
        expect(emitted).toContainEqual(["uptime", 1, "1y", 0]);
    });

    test("retention cleanup racing a tracked write removes only expired data", async () => {
        // Retention uses SQLite's wall clock, so keep the fixture and calculator on the same clock.
        const now = dayjs.utc();
        const { data, store } = await createRuntime("retention", now);
        await store.exec(
            "INSERT INTO heartbeat (monitor_id, status, msg, time, important) VALUES (1, 0, 'expired', ?, 1)",
            [store.isoDateTimeMillis(now.subtract(31, "day"))]
        );
        const coordinator = makeMaintenanceGate();
        await store.exec("INSERT INTO setting (key, value, type) VALUES ('keepDataPeriodDays', '30', 'general')");
        await using runtime = ManagedRuntime.make(
            DataRetention.layer.pipe(
                Layer.provide(SettingsStore.layer),
                Layer.provide(Sqlite.layerFromStore(store)),
                Layer.provide(HeartbeatCache.layerFromDataPlane(data))
            )
        );

        await Promise.all([
            coordinator.run(() => data.write(heartbeat(store, { time: store.isoDateTimeMillis(now) }))),
            coordinator.maintain(() => runtime.runPromise(DataRetention.use((retention) => retention.clearOldData))),
        ]);

        const list = await data.list(1);
        expect(list).toHaveLength(1);
        expect(list[0].msg).toBe("OK");
        expect((await data.stats(1)).day.uptime).toBe(1);
    });
});
