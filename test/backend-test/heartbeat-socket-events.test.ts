import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import os from "node:os";
import { withMonitorLifecycle } from "@/../test/monitor-lifecycle";
import {
    accounts,
    createSocketHandlers,
    withFakeMonitorLifecycle,
    interruptions,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { storedTime } from "@/../test/heartbeats";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { LoadedMonitor } from "@/server/services/monitor-runner";
import { Heartbeats } from "@/server/services/heartbeats";
import { toSqliteError } from "@/server/services/sqlite";
import { chartSocketHandler } from "@/server/socket-handlers/chart-socket-handler";
import { clearSocketHandler } from "@/server/socket-handlers/clear-socket-handler";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";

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

test("the chart and the clearing of events refuse the monitor of another account", async () => {
    const { heartbeats, realtime } = handlers;
    chartSocketHandler(client.socket, heartbeats.runtime);
    clearSocketHandler(client.socket, withMonitorLifecycle(heartbeats.runtime, {}), realtime);
    await heartbeats.record(3, { msg: "theirs", important: true });
    const refused = { ok: false, msg: "You do not own this monitor." };
    expect(await client.request("getMonitorChartData", 3, 24)).toEqual(refused);
    expect(await client.request("clearEvents", 3)).toEqual(refused);
    expect(await heartbeats.latest(3)).toMatchObject({ msg: "theirs", important: 1 });
});

const lists = ({ received }: Client) => received.filter((message) => message.includes('"heartbeatList"'));

const whileListsAreRead: Array<[string, (reading: Client) => Promise<object>, boolean]> = [
    ["nothing happened", async () => ({}), true],
    ...interruptions.map(([name, interrupt]): (typeof whileListsAreRead)[number] => [name, interrupt, false]),
];

test.each(whileListsAreRead)(
    "a login sends the last 100 heartbeats, but not to another account: %s",
    async (_name, act, isSent) => {
        for (let number = 0; number <= 100; number++) {
            await handlers.store.exec("INSERT INTO heartbeat (monitor_id, status, msg, time) VALUES (1, 1, ?, ?)", [
                `beat ${number}.`,
                storedTime(Date.UTC(2026, 0, 1) + number * 60_000),
            ]);
        }
        const reading = await handlers.connect();
        const repository = await handlers.repositories.runPromise(HeartbeatRepository);
        const { list } = repository;
        const held = spyOn(repository, "list").mockImplementationOnce((...args) =>
            Effect.tap(list(...args), () =>
                Effect.promise(async () => {
                    await act(reading);
                    reading.received.length = 0;
                })
            )
        );
        await reading.loginAs(accounts.admin);
        expect(held).toHaveBeenCalled();
        held.mockRestore();

        const sent = lists(reading).filter((message) => message.includes("beat "));
        expect(sent).toHaveLength(isSent ? 1 : 0);
        if (isSent) {
            const numbers = [...(sent[0] ?? "").matchAll(/beat (\d+)\./g)].map(([, number]) => Number(number));
            expect(numbers).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
        }
    }
);

const ofPeriod = (...minutes: Array<number>) => ({
    ok: true,
    data: minutes.map((past) => ({ msg: `${past} minutes ago` })),
});

test("the heartbeats of a period end now", async () => {
    const { heartbeats, repositories, server, settings, store } = handlers;
    const runtime = withFakeMonitorLifecycle(store, repositories, async () => {});
    monitorSocketHandler(client.socket, store, runtime, server, settings, os.tmpdir());
    for (const minutes of [121, 119, 61, 59, 1]) {
        await heartbeats.record(1, { msg: `${minutes} minutes ago`, time: storedTime(Date.now() - minutes * 60_000) });
    }
    expect(await client.request("getMonitorBeats", 1, 1)).toMatchObject(ofPeriod(59, 1));
    expect(await client.request("getMonitorBeats", 1, 2)).toMatchObject(ofPeriod(119, 61, 59, 1));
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
    const runtime = withMonitorLifecycle(heartbeats.runtime, {
        suspend: (isSelected = () => true) =>
            Effect.sync(() => {
                const ids = loaded.flatMap((monitor) => (isSelected(monitor) ? [monitor.id] : []));
                trace.push(`stop ${ids}`);
                return Effect.suspend(() => {
                    trace.push(`start ${ids}`);
                    return canStart ? Effect.void : Effect.fail(toSqliteError(new Error("start failed")));
                });
            }),
    });
    clearSocketHandler(client.socket, runtime, realtime);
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
