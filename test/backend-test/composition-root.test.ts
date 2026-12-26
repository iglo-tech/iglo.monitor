// @ts-nocheck

import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { makeHeartbeats } from "@/../test/heartbeats";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { SQLiteStore } from "@/server/sqlite-store";
import { checksOf } from "@/../test/monitor-checks";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { loadMonitor } from "@/../test/monitors";
import { Heartbeats } from "@/server/services/heartbeats";
import { UP } from "@/constants";

const runtimes = [];

async function createRuntime(name, timezone, trustProxy) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), `iglo-monitor-composition-${name}-`));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    const settings = makeSettings(store);
    const repositories = makeRepositories(store, () => server);
    const server = new IgloMonitorServer(store, settings, defaultAppConfig, unusedDataPaths, () => {}, repositories);
    const heartbeats = makeHeartbeats(store);
    const emissions = [];
    server.environmentTimezone = undefined;
    server.jwtSecret = `${name}-jwt`;
    server.io = {
        to(room) {
            return {
                emit(event, payload) {
                    emissions.push({ room, event, payload });
                },
            };
        },
    };

    await store.exec("INSERT INTO user (id, username, active) VALUES (1, ?, 1)", [`${name}-user`]);
    await store.exec(
        "INSERT INTO monitor (id, name, user_id, active, interval, type, conditions, kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes) VALUES (1, ?, 1, 1, 60, 'push', '[]', '[]', '{}', '[]')",
        [`${name}-monitor`]
    );
    await store.exec(
        "INSERT INTO maintenance (id, title, description, user_id, active, strategy, start_time, end_time, weekdays, days_of_month, timezone, duration) VALUES (1, ?, '', 1, 0, 'manual', '00:00', '00:00', '[]', '[]', 'SAME_AS_SERVER', 0)",
        [`${name}-maintenance`]
    );
    await settings.set("serverTimezone", timezone, "general");
    await settings.set("trustProxy", trustProxy, "general");
    await settings.set("primaryBaseURL", `https://${name}.example`, "general");
    await settings.set("apiKey", `${name}-token`, "general");

    const runtime = { directory, emissions, heartbeats, name, server, settings, repositories, store };
    runtimes.push(runtime);
    return runtime;
}

async function disposeRuntime(runtime) {
    await runtime.settings.dispose();
    await runtime.repositories.dispose();
    if (runtime.store.isOpen()) {
        await runtime.store.close();
    }
    fs.rmSync(runtime.directory, { recursive: true, force: true });
}

afterEach(async () => {
    for (const runtime of runtimes.splice(0)) {
        await disposeRuntime(runtime);
    }
});

describe("explicit composition root", () => {
    const modules = [
        "src/server/sqlite-store.ts",
        "src/server/sqlite-model-mapping.ts",
        "src/server/model/monitor.ts",
        "src/server/services/domain-expiry.ts",
        "src/server/jobs.ts",
    ].map((modulePath) => pathToFileURL(path.join(process.cwd(), modulePath)).href);
    const orders = [
        ["the usual", modules],
        ["the opposite", [...modules].reverse()],
        ["a mixed", [modules[3], modules[0], modules[4], modules[2], modules[1]]],
    ];

    test.each(orders)(
        "a fresh process imports the store, registry, models, and scheduler boundaries in %s order",
        (_name, order) => {
            const imports = order.map((modulePath) => `await import(${JSON.stringify(modulePath)});`).join("");
            const result = Bun.spawnSync([process.execPath, "-e", imports]);
            expect(new TextDecoder().decode(result.stderr)).toBe("");
            expect(result.exitCode).toBe(0);
        },
        60_000
    );

    test("two real runtimes keep settings, models, data planes, registries, and emissions isolated", async () => {
        const first = await createRuntime("first", "UTC", false);
        const second = await createRuntime("second", "Asia/Tokyo", true);

        expect(await Promise.all([first.server.getTimezone(), second.server.getTimezone()])).toEqual([
            "UTC",
            "Asia/Tokyo",
        ]);
        expect(await Promise.all([first.settings.get("trustProxy"), second.settings.get("trustProxy")])).toEqual([
            false,
            true,
        ]);
        expect(
            await Promise.all([first.settings.get("primaryBaseURL"), second.settings.get("primaryBaseURL")])
        ).toEqual(["https://first.example", "https://second.example"]);

        const firstBeat = {
            status: UP,
            msg: "first-heartbeat",
            time: first.store.isoDateTimeMillis(new Date("2026-01-01T00:00:00Z")),
            ping: 11,
            duration: 60,
            important: 1,
            retries: 0,
        };
        const secondBeat = {
            status: UP,
            msg: "second-heartbeat",
            time: second.store.isoDateTimeMillis(new Date("2025-12-31T23:59:50Z")),
            ping: 22,
            duration: 60,
            important: 1,
            retries: 0,
        };
        await first.heartbeats.record(1, firstBeat);
        expect(await second.heartbeats.latest(1)).toBeUndefined();
        expect((await second.heartbeats.stats(1)).day.avgPing).toBeNull();
        await second.heartbeats.record(1, secondBeat);
        expect((await first.heartbeats.latest(1)).msg).toBe("first-heartbeat");
        expect((await second.heartbeats.latest(1)).msg).toBe("second-heartbeat");
        expect((await first.heartbeats.stats(1)).day.avgPing).toBe(11);
        expect((await second.heartbeats.stats(1)).day.avgPing).toBe(22);

        // Only the server that is reset reads its statistics again.
        for (const { store } of [first, second]) {
            await store.exec("UPDATE stat_minutely SET ping = 99");
        }
        await first.heartbeats.runtime.runPromise(Heartbeats.use(({ reset }) => reset));
        expect((await first.heartbeats.stats(1)).day.avgPing).toBe(99);
        expect((await second.heartbeats.stats(1)).day.avgPing).toBe(22);

        const firstMonitor = await loadMonitor(first.store, 1);
        const secondMonitor = await loadMonitor(second.store, 1);
        // A push is not due yet, so each check only finds out when to look again, from its own last heartbeat.
        setSystemTime(new Date("2026-01-01T00:00:20Z"));
        const delays = await Promise.all([
            checksOf(firstMonitor, { io: first.server.io, server: first.server, heartbeats: first.heartbeats })(),
            checksOf(secondMonitor, {
                io: second.server.io,
                server: second.server,
                heartbeats: second.heartbeats,
            })(),
        ]);
        setSystemTime();
        expect(delays).toEqual([41_000, 31_000]);

        await Promise.all([first.server.loadMaintenanceList(), second.server.loadMaintenanceList()]);
        await Promise.all([
            first.server.sendMonitorList({ userID: 1 }),
            second.server.sendMonitorList({ userID: 1 }),
            first.server.sendMaintenanceListByUserID(1),
            second.server.sendMaintenanceListByUserID(1),
        ]);
        expect(JSON.stringify(first.emissions)).toContain("first-monitor");
        expect(JSON.stringify(first.emissions)).toContain("first-maintenance");
        expect(JSON.stringify(first.emissions)).not.toContain("second-");
        expect(JSON.stringify(second.emissions)).toContain("second-monitor");
        expect(JSON.stringify(second.emissions)).toContain("second-maintenance");
        expect(JSON.stringify(second.emissions)).not.toContain("first-");

        const [firstGlobalping, secondGlobalping, firstSmtp, secondSmtp] = await Promise.all([
            first.server.getMonitorType("globalping"),
            second.server.getMonitorType("globalping"),
            first.server.notificationProviderRegistry.get("smtp"),
            second.server.notificationProviderRegistry.get("smtp"),
        ]);
        expect(firstGlobalping).not.toBe(secondGlobalping);
        expect(firstGlobalping.store).toBe(first.store);
        expect(secondGlobalping.store).toBe(second.store);
        expect(firstSmtp).not.toBe(secondSmtp);
        expect(first.server.monitorRuntimeRegistry.getLoadedTypes()).toEqual(["globalping"]);
        expect(second.server.monitorRuntimeRegistry.getLoadedTypes()).toEqual(["globalping"]);
        expect(first.server.notificationProviderRegistry.getLoadedProviders()).toEqual(["smtp"]);
        expect(second.server.notificationProviderRegistry.getLoadedProviders()).toEqual(["smtp"]);

        await first.settings.dispose();
        await first.store.close();
        expect(second.store.isOpen()).toBe(true);
        expect(await second.settings.get("apiKey")).toBe("second-token");
    });
});
