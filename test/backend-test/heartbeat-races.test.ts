import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { makeHeartbeats, storedTime } from "@/../test/heartbeats";
import { makeMaintenanceGate } from "@/../test/maintenance-gate";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { Heartbeats } from "@/server/services/heartbeats";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    await handlers.store.exec(
        "INSERT INTO monitor (id, name, user_id, type) VALUES (1, 'one', 1, 'manual'), (2, 'two', 1, 'manual')"
    );
});

afterEach(() => handlers.dispose());

/** Holds back the first transaction of the store until `release`. */
function holdFirstWrite() {
    const { store } = handlers;
    const { promise: started, resolve: start } = Promise.withResolvers<void>();
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const transact: SQLiteStore["transact"] = store.transact.bind(store);
    spyOn(store, "transact").mockImplementationOnce(async (work) => {
        start();
        await released;
        return transact(work);
    });
    return { started, release };
}

test("concurrent writes are all counted, and maintenance waits for them", async () => {
    const { heartbeats, store } = handlers;
    const gate = makeMaintenanceGate();
    const { started, release } = holdFirstWrite();
    const writes = [1, 2].map(() => gate.run(() => heartbeats.record(1)));
    await started;
    let isMaintained = false;
    const maintenance = gate.maintain(async () => {
        isMaintained = true;
    });
    await Bun.sleep(0);
    expect(isMaintained).toBe(false);

    release();
    await Promise.all([...writes, maintenance]);
    expect(isMaintained).toBe(true);
    expect(await heartbeats.list(1)).toHaveLength(2);
    expect((await heartbeats.stats(1)).day).toMatchObject({ uptime: 1, avgPing: 0 });
    expect(await store.getCell("SELECT SUM(up) FROM stat_minutely")).toBe(2);
});

test("a clearing under maintenance comes after a write that runs and before the next one", async () => {
    const { heartbeats } = handlers;
    const gate = makeMaintenanceGate();
    const { started, release } = holdFirstWrite();
    const before = gate.run(() => heartbeats.record(1, { msg: "before" }));
    await started;
    let isClearing = false;
    const clear = gate.maintain(async () => {
        isClearing = true;
        await heartbeats.runtime.runPromise(Heartbeats.use((service) => service.clearMonitor(1, 1)));
    });
    const after = gate.run(() => heartbeats.record(1, { msg: "after" }));
    await Bun.sleep(0);
    expect(isClearing).toBe(false);

    release();
    await Promise.all([before, clear, after]);
    expect((await heartbeats.list(1)).map(({ msg }) => msg)).toEqual(["after"]);
});

test("every beat counts although the uptime of its monitor leaves the memory between and during writes", async () => {
    const { store } = handlers;
    const heartbeats = makeHeartbeats(store, 1);
    await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
            Promise.all([
                heartbeats.record(1),
                heartbeats.record(2, { status: DOWN }),
                heartbeats.stats(1 + (index % 2)),
            ])
        )
    );
    expect(
        await store.getAll(
            `SELECT monitor_id, SUM(up) AS up, SUM(down) AS down FROM stat_minutely
             GROUP BY monitor_id ORDER BY monitor_id`
        )
    ).toEqual([
        { monitor_id: 1, up: 10, down: 0 },
        { monitor_id: 2, up: 0, down: 10 },
    ]);
    expect((await heartbeats.stats(1)).day.uptime).toBe(1);
    expect((await heartbeats.stats(2)).day.uptime).toBe(0);
});

test("pending counts as down, maintenance does not count, and a ping of zero is a ping", async () => {
    const { heartbeats, store } = handlers;
    const start = Date.now();
    const statuses = [UP, DOWN, PENDING, MAINTENANCE];
    for (const [index, status] of statuses.entries()) {
        await heartbeats.record(1, {
            status,
            ping: status === UP ? 0 : null,
            important: index % 2,
            retries: index,
            time: storedTime(start + index * 1000),
        });
    }
    const list = await heartbeats.list(1);
    expect(list.map(({ status, important, retries }) => [status, important, retries])).toEqual(
        statuses.map((status, index) => [status, index % 2, index])
    );
    expect(list[0]?.ping).toBe(0);
    expect((await heartbeats.stats(1)).day).toMatchObject({ uptime: 1 / 3, avgPing: 0 });
    expect(await store.getCol("SELECT extras FROM stat_daily WHERE extras IS NOT NULL")).toEqual(['{"maintenance":1}']);
});

test("a first beat that is pending with a ping of zero is listed with it, but has no average", async () => {
    const { heartbeats } = handlers;
    await heartbeats.record(1, { status: PENDING, ping: 0, important: true, retries: 1 });
    expect(await heartbeats.list(1)).toMatchObject([{ status: PENDING, ping: 0, important: 1, retries: 1 }]);
    expect((await heartbeats.stats(1)).day).toMatchObject({ uptime: 0, avgPing: null });
});

test("the removal of old beats next to a write removes only old ones", async () => {
    const { heartbeats, store } = handlers;
    await heartbeats.record(1, { msg: "expired", time: storedTime(Date.now() - 31 * 86_400_000), important: true });
    await store.exec("DELETE FROM stat_daily");
    await store.exec("INSERT INTO setting (key, value, type) VALUES ('keepDataPeriodDays', '30', 'general')");
    await using runtime = ManagedRuntime.make(
        DataRetention.layer.pipe(
            Layer.provide(SettingsStore.layer),
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provide(heartbeats.layer)
        )
    );
    const gate = makeMaintenanceGate();
    await Promise.all([
        gate.run(() => heartbeats.record(1)),
        gate.maintain(() => runtime.runPromise(DataRetention.use((retention) => retention.clearOldData))),
    ]);
    expect((await heartbeats.list(1)).map(({ msg }) => msg)).toEqual(["OK"]);
    expect((await heartbeats.stats(1)).day.uptime).toBe(1);
});
