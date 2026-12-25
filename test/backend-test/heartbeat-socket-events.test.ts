import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { LoadedMonitor } from "@/server/services/monitor-runner";
import { Heartbeats } from "@/server/services/heartbeats";
import { toSqliteError } from "@/server/services/sqlite";
import { chartSocketHandler } from "@/server/socket-handlers/chart-socket-handler";
import { clearSocketHandler } from "@/server/socket-handlers/clear-socket-handler";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    await handlers.store.exec(
        "INSERT INTO monitor (id, name, user_id) VALUES (1, 'one', 1), (2, 'two', 1), (3, 'three', 2)"
    );
    client = await handlers.connect();
    await client.loginAs(accounts.admin);
});

afterEach(() => handlers.dispose());

test("the chart refuses a monitor or period of the wrong kind before it reads anything", async () => {
    const { heartbeats, store } = handlers;
    chartSocketHandler(client.socket, heartbeats.runtime);
    const read = spyOn(store, "getAll");
    for (const [id, period, msg] of [
        [{ toString: null, valueOf: null }, 24, "Invalid arguments."],
        [[1], 24, "Invalid arguments."],
        [1, {}, "Invalid arguments."],
        [1, null, "Invalid period."],
    ]) {
        expect(await client.request("getMonitorChartData", id, period)).toEqual({ ok: false, msg: String(msg) });
    }
    expect(read).not.toHaveBeenCalled();
    expect(await client.request("getMonitorChartData", null, 24)).toEqual({
        ok: false,
        msg: "You do not own this monitor.",
    });
    expect(await client.request("getMonitorChartData", "1", "24")).toMatchObject({ ok: true });
});

test("a clearing stops the monitors, clears, starts them, sends the list and then replies", async () => {
    const { heartbeats, realtime } = handlers;
    const trace: Array<string> = [];
    const services = await heartbeats.runtime.runPromise(Heartbeats);
    const repository = await heartbeats.runtime.runPromise(HeartbeatRepository);
    const { clearAll, clearMonitor } = services;
    const { clearEvents } = repository;
    const traced = <A, E>(name: string, work: Effect.Effect<A, E>) =>
        Effect.tap(work, () => Effect.sync(() => trace.push(name)));
    spyOn(repository, "clearEvents").mockImplementation((...args) => traced("clear events", clearEvents(...args)));
    spyOn(services, "clearMonitor").mockImplementation((...args) => traced("clear monitor", clearMonitor(...args)));
    const clearingAll = spyOn(services, "clearAll").mockImplementation((...args) =>
        traced("clear all", clearAll(...args))
    );
    const to: typeof realtime.to = realtime.to.bind(realtime);
    spyOn(realtime, "to").mockImplementation((room) => {
        const target = to(room);
        return {
            emit: (event, ...args) => {
                trace.push(`send ${event} ${JSON.stringify(args)}`);
                return target.emit(event, ...args);
            },
        };
    });
    const loaded = [
        [1, 1],
        [2, 1],
        [3, 2],
    ].map(
        ([id = 0, user_id = 0]) =>
            new LoadedMonitor({
                id,
                user_id,
                active: 1,
                interval: 60,
                type: "http",
                normalizeRuntimeConfig: () => {},
            })
    );
    let canStart = true;
    clearSocketHandler(client.socket, heartbeats.runtime, realtime, {
        suspend: async (isSelected = () => true) => {
            const ids = loaded.flatMap((monitor) => (isSelected(monitor) ? [monitor.id] : []));
            trace.push(`stop ${ids}`);
            return async () => {
                trace.push(`start ${ids}`);
                if (!canStart) {
                    throw new Error("start failed");
                }
            };
        },
    });
    const traceOf = async (event: string, ...args: Array<unknown>) => {
        await heartbeats.record(1, { msg: "beat", important: true });
        trace.length = 0;
        const reply = await client.request(event, ...args);
        return [...trace, reply];
    };
    const emptyList = "send heartbeatList [1,[],true]";

    expect(await traceOf("clearEvents", 1)).toEqual(["clear events", { ok: true }]);
    expect(await heartbeats.latest(1)).toMatchObject({ msg: "", important: 0 });
    expect(await traceOf("clearHeartbeats", 1)).toEqual([
        "stop 1",
        "clear monitor",
        "start 1",
        emptyList,
        { ok: true },
    ]);
    expect(await traceOf("clearStatistics")).toEqual(["stop 1,2", "clear all", "start 1,2", { ok: true }]);
    expect(await heartbeats.list(1)).toEqual([]);

    // The clearing is done, and the lifecycle tries the start again.
    canStart = false;
    expect(await traceOf("clearStatistics")).toEqual(["stop 1,2", "clear all", "start 1,2", { ok: true }]);
    expect(await traceOf("clearHeartbeats", 1)).toEqual([
        "stop 1",
        "clear monitor",
        "start 1",
        emptyList,
        { ok: true },
    ]);

    clearingAll.mockReturnValue(Effect.fail(toSqliteError(new Error("clear failed"))));
    expect(await traceOf("clearStatistics")).toEqual(["stop 1,2", "start 1,2", { ok: false, msg: "clear failed" }]);
});
