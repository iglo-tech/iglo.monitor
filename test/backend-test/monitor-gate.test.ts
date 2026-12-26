import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { withMonitorLifecycle } from "@/../test/monitor-lifecycle";
import { makeAlerts } from "@/../test/alerts";
import { defaultAppConfig } from "@/../test/app-config";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import type { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { makeHeartbeats } from "@/../test/heartbeats";
import type { TestHeartbeats } from "@/../test/heartbeats";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { clearSocketHandler } from "@/server/socket-handlers/clear-socket-handler";
import type { LoadedMonitor } from "@/server/services/monitor-runner";
import { dataPathsIn } from "@/server/services/data-directory";
import { makeRunner } from "@/../test/monitor-checks";
import { makeSettings } from "@/../test/settings";
import { Heartbeats } from "@/server/services/heartbeats";
import { toSqliteError } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

import { makeMaintenanceGate } from "../maintenance-gate";

dayjs.extend(utc);
dayjs.extend(timezone);

// Bug #308 blocked the server for good, so a regression must fail the test instead of stopping the gate.
const TIME_LIMIT = 5000;

let directory: string;
let store: SQLiteStore;
let settings: ReturnType<typeof makeSettings>;
let server: IgloMonitorServer;
let heartbeats: TestHeartbeats;
let gate: DatabaseMaintenanceCoordinator;
let runner: ReturnType<typeof makeRunner>;
let alerts: ReturnType<typeof makeAlerts>;
let monitors: Array<LoadedMonitor>;
/** One for each started monitor whose first check has not asked yet to store its result. */
let waiting: Array<() => void>;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-gate-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, 'first', 1), (2, 'second', 1)");
    settings = makeSettings(store);
    server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPathsIn(directory));
    heartbeats = makeHeartbeats(store);
    const gateRuntime = ManagedRuntime.make(DatabaseMaintenance.layer);
    gate = makeMaintenanceGate(gateRuntime);
    const service = await gateRuntime.runPromise(DatabaseMaintenance);
    monitors = [];
    waiting = [];
    alerts = makeAlerts(store);
    runner = makeRunner({
        server,
        heartbeats,
        alerts,
        gate: {
            ...service,
            run: (work) =>
                Effect.suspend(() => {
                    waiting.shift()?.();
                    return service.run(work);
                }),
        },
    });
});

afterEach(async () => {
    await Promise.race([runner.dispose(), Bun.sleep(500)]);
    await settings.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

/** Starts a monitor, and returns when its first check asks to store its result. */
async function startUntilGate(id: number) {
    const monitor = await runner.load(id);
    monitors.push(monitor);
    const { promise: reached, resolve } = Promise.withResolvers<void>();
    waiting.push(resolve);
    await runner.start(monitor);
    await reached;
    return monitor;
}

/** Sends the event of the first user, whose monitors stop and start in the runner. */
async function clearStatistics(startAgain = startUntilGate) {
    const events = new Map<string, (...args: Array<unknown>) => Promise<void>>();
    const socket = { userID: 1, on: events.set.bind(events) };
    const suspend = async (isSelected: (monitor: LoadedMonitor) => boolean) => {
        const selected = monitors.filter(isSelected);
        await Promise.all(selected.map((monitor) => runner.stop(monitor)));
        return Effect.promise(async () => {
            await Promise.all(selected.map(({ id }) => startAgain(id)));
        });
    };
    const runtime = withMonitorLifecycle(heartbeats.runtime, {
        suspend: (isSelected = () => true) => Effect.promise(() => suspend(isSelected)),
    });
    clearSocketHandler(socket, runtime, new BunRealtimeAdapter());
    const { promise: replied, resolve } = Promise.withResolvers<unknown>();
    await events.get("clearStatistics")?.(resolve);
    return replied;
}

const addMonitor = (id: number, userID: number) =>
    store.exec(
        "INSERT INTO monitor (id, name, user_id, active, interval, type, manual_status) VALUES (?, 'Monitor', ?, 1, 3600, 'manual', 1)",
        [id, userID]
    );
const storedBeats = () => store.getCol("SELECT monitor_id FROM heartbeat ORDER BY monitor_id");

async function untilStored(expected: Array<number>) {
    while (JSON.stringify(await storedBeats()) !== JSON.stringify(expected)) {
        await Bun.sleep(5);
    }
}

test.each([
    ["succeeds", { ok: true }],
    ["fails", { ok: false, msg: "clear failed" }],
])(
    "a clear that %s ends although finished checks wait, and every monitor goes on",
    async (_name, expected) => {
        if (!expected.ok) {
            const services = await heartbeats.runtime.runPromise(Heartbeats);
            spyOn(services, "clearAll").mockReturnValue(Effect.fail(toSqliteError(new Error("clear failed"))));
        }
        await addMonitor(1, 1);
        await addMonitor(2, 1);
        await addMonitor(3, 2);
        const closed = Promise.withResolvers<void>();
        const cleared = gate.maintain(async () => {
            await closed.promise;
            const reply = await clearStatistics();
            // Nothing was stored while the gate was closed, neither by a stopped check nor by another one.
            expect(await storedBeats()).toEqual([]);
            return reply;
        });
        for (const id of [1, 2, 3]) {
            await startUntilGate(id);
        }
        const stopped = monitors.slice(0, 2);
        closed.resolve();

        expect(await cleared).toEqual(expected);
        // One heartbeat each: from the new check of a stopped monitor, and from the first check of the other one.
        await untilStored([1, 2, 3]);
        expect(stopped.map(({ isStop }) => isStop)).toEqual([true, true]);
        await Bun.sleep(20);
        expect(await storedBeats()).toEqual([1, 2, 3]);
    },
    TIME_LIMIT
);

test(
    "a clear succeeds although a monitor does not start again",
    async () => {
        await addMonitor(1, 1);
        await startUntilGate(1);
        await untilStored([1]);
        expect(await clearStatistics(() => Promise.reject(new Error("database is locked")))).toEqual({ ok: true });
        expect(await storedBeats()).toEqual([]);
    },
    TIME_LIMIT
);

test(
    "a running request can stop a monitor while a cleanup waits for that request",
    async () => {
        await addMonitor(1, 1);
        const release = Promise.withResolvers<void>();
        const paused = gate.run(async () => {
            await release.promise;
            await runner.stop(monitors[0]);
        });
        let cleaned = false;
        const cleanup = gate.maintain(() => {
            cleaned = true;
        });
        await startUntilGate(1);
        expect(cleaned).toBe(false);

        release.resolve();
        await Promise.all([paused, cleanup]);
        expect(cleaned).toBe(true);
        expect(await storedBeats()).toEqual([]);
    },
    TIME_LIMIT
);

test(
    "without a stop, a check waits for every queued cleanup and is stored then",
    async () => {
        await addMonitor(1, 1);
        const first = Promise.withResolvers<void>();
        const second = Promise.withResolvers<void>();
        const cleanups = [gate.maintain(() => first.promise), gate.maintain(() => second.promise)];
        await startUntilGate(1);
        first.resolve();
        await cleanups[0];
        await Bun.sleep(20);
        expect(await storedBeats()).toEqual([]);
        second.resolve();
        await cleanups[1];
        await untilStored([1]);
    },
    TIME_LIMIT
);

test(
    "a stop waits for a check that is storing its result",
    async () => {
        await addMonitor(1, 1);
        await store.exec("UPDATE monitor SET manual_status = 0 WHERE id = 1");
        const alerting = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        alerts.send = async () => {
            alerting.resolve();
            await release.promise;
        };
        const monitor = await startUntilGate(1);
        await alerting.promise;
        let hasStopped = false;
        const stopping = runner.stop(monitor).then(() => {
            hasStopped = true;
        });
        await Bun.sleep(20);
        expect([await storedBeats(), hasStopped]).toEqual([[1], false]);
        release.resolve();
        await stopping;
        expect(await storedBeats()).toEqual([1]);
    },
    TIME_LIMIT
);
