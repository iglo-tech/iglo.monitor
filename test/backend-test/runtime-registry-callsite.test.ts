// @ts-nocheck

import { makeAlerts } from "@/../test/alerts";
import { answerPush, checksOf } from "@/../test/monitor-checks";
import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import { afterEach, describe, expect, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { makeHeartbeats } from "@/../test/heartbeats";
import { legacyMonitor } from "@/server/legacy-monitor";
import { MonitorRuntimeRegistry } from "@/server/monitor-runtime-registry";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { SQLiteStore } from "@/server/sqlite-store";
import { fakeProvider, testRegistry } from "@/../test/notification-registry";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { Notification } from "@/server/notification";
import { certificate, makeCertificates } from "@/../test/certificates";
import { loadMonitor } from "@/../test/monitors";
import { UP } from "@/constants";

const resources = [];

dayjs.extend(utc);
dayjs.extend(timezone);

async function createRuntime(name, type = "owned") {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `iglo-monitor-registry-${name}-`));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, ?, 1)", [`${name}-owner`]);
    await store.exec("INSERT INTO monitor (id, name, user_id, active, interval, type) VALUES (1, ?, 1, 1, 60, ?)", [
        `${name}-monitor`,
        type,
    ]);
    const heartbeats = makeHeartbeats(store);
    const settings = makeSettings(store);
    resources.push({ directory, settings, store });
    return { heartbeats, settings, store };
}

function createServer(owner, store, settings, monitorInstances = [], sends = []) {
    const server = new IgloMonitorServer(store, settings, defaultAppConfig, unusedDataPaths);
    server.monitorRuntimeRegistry = new MonitorRuntimeRegistry(server, {
        owned: {
            load: async () => {
                const instance = {
                    owner,
                    check(_monitor, heartbeat) {
                        heartbeat.status = UP;
                        heartbeat.msg = owner;
                    },
                };
                monitorInstances.push(instance);
                return instance;
            },
        },
    });
    server.monitorTypeList = server.monitorRuntimeRegistry.monitorTypeList;
    const provider = (name) => async () => ({
        default: fakeProvider(name, () => {
            sends.push({ owner, name });
            return "sent";
        }),
    });
    server.notificationProviderRegistry = testRegistry({
        loaders: {
            domain: provider("domain"),
            normal: provider("normal"),
            cert: provider("cert"),
        },
    });
    server.runtime = makeRepositories(store);
    server.io = {
        rooms: new Map(),
        to: () => ({ emit() {} }),
    };
    server.getTimezone = async () => "UTC";
    server.getTimezoneOffset = () => "+00:00";
    server.sendMaintenanceListByUserID = async () => {};
    return server;
}

afterEach(async () => {
    for (const { directory, settings, store } of resources.splice(0)) {
        await settings.dispose();
        await store.close();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

describe("runtime registry production call sites", () => {
    test("parallel scheduler checks use the monitor providers of their own server", async () => {
        const firstInstances = [];
        const secondInstances = [];
        const firstRuntime = await createRuntime("first");
        const secondRuntime = await createRuntime("second");
        const first = createServer("first", firstRuntime.store, firstRuntime.settings, firstInstances);
        const second = createServer("second", secondRuntime.store, secondRuntime.settings, secondInstances);
        const firstMonitor = await loadMonitor(firstRuntime.store, 1);
        const secondMonitor = await loadMonitor(secondRuntime.store, 1);
        await Promise.all([
            checksOf(firstMonitor, { io: first.io, server: first, heartbeats: firstRuntime.heartbeats })(),
            checksOf(secondMonitor, { io: second.io, server: second, heartbeats: secondRuntime.heartbeats })(),
        ]);

        expect(first.monitorRuntimeRegistry.getLoadedTypes()).toEqual(["owned"]);
        expect(second.monitorRuntimeRegistry.getLoadedTypes()).toEqual(["owned"]);
        expect(firstInstances).toHaveLength(1);
        expect(secondInstances).toHaveLength(1);
        expect(firstInstances[0]).not.toBe(secondInstances[0]);
    });

    test("API push and certificate notifications resolve providers from the passed runtime", async () => {
        const sends = [];
        const { heartbeats, settings, store } = await createRuntime("notifications", "push");
        const runtimeServer = createServer("runtime", store, settings, [], sends);
        await store.exec(
            "UPDATE monitor SET push_token = 'owner-token', maxretries = 0, kafka_producer_brokers = '[]', rabbitmq_nodes = '[]', conditions = '[]' WHERE id = 1"
        );
        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'normal', 1, ?)", [
            JSON.stringify({ type: "normal" }),
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1)");
        await heartbeats.record(1, {
            status: UP,
            msg: "up",
            ping: 1,
            important: 1,
            duration: 60,
            retries: 0,
            time: store.isoDateTimeMillis(dayjs.utc().subtract(1, "minute")),
        });

        const response = await answerPush(new Request("http://localhost/api/push/owner-token?status=down&msg=down"), {
            server: runtimeServer,
            store,
            heartbeats,
            alerts: makeAlerts(store, runtimeServer.notificationProviderRegistry),
        });
        expect(await response.json()).toEqual({ ok: true });
        expect(runtimeServer.notificationProviderRegistry.getLoadedProviders()).toEqual(["normal"]);

        await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (2, 'cert', 1, ?)", [
            JSON.stringify({ type: "cert" }),
        ]);
        await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 2)");
        const certificates = makeCertificates(store, (stored, text) =>
            Notification.send(runtimeServer.notificationProviderRegistry, stored, text)
        );
        try {
            await certificates.observe(legacyMonitor(await loadMonitor(store, 1)), {
                certInfo: certificate({ daysRemaining: 1 }),
            });
        } finally {
            await certificates.dispose();
        }

        expect(runtimeServer.notificationProviderRegistry.getLoadedProviders().sort()).toEqual(["cert", "normal"]);
        expect(sends.map(({ name }) => name)).toEqual(["normal", "normal", "cert"]);
    });
});
