import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { heartbeatLayer } from "@/../test/heartbeats";
import { DOWN, UP } from "@/constants";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { NewBeat } from "@/server/repositories/heartbeats";
import { Heartbeats } from "@/server/services/heartbeats";
import { Sqlite } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";

const beat = (changes: Partial<NewBeat> = {}): NewBeat => ({
    status: UP,
    time: "2030-01-01 12:00:00.000",
    important: false,
    msg: "OK",
    ping: 10,
    ...changes,
});

let directory: string;
let store: SQLiteStore;
let runtime: ManagedRuntime.ManagedRuntime<Heartbeats | HeartbeatRepository | Sqlite, unknown>;

const run = <A, E>(effect: Effect.Effect<A, E, Heartbeats | HeartbeatRepository | Sqlite>) =>
    runtime.runPromise(effect);
const repository = <A, E>(use: (beats: HeartbeatRepository["Service"]) => Effect.Effect<A, E>) =>
    run(HeartbeatRepository.use(use));
const text = (rows: ReadonlyArray<{ readonly msg: unknown }>) => rows.map(({ msg }) => msg);
const record = (monitorID: number, changes?: Partial<NewBeat>) =>
    Heartbeats.use((heartbeats) => heartbeats.exclusively(monitorID, (beats) => beats.record(beat(changes))));
const inTurn = <A, E>(monitorID: number, work: Effect.Effect<A, E>) =>
    Heartbeats.use((heartbeats) => heartbeats.exclusively(monitorID, () => work));
const uptimeToday = (monitorID: number) =>
    Effect.map(
        Heartbeats.use((heartbeats) => heartbeats.stats(monitorID)),
        (stats) => stats.year.uptime
    );
const messages = () => store.getAll("SELECT monitor_id, msg FROM heartbeat ORDER BY id");
const countOf = (table: string) => store.getCell(`SELECT COUNT(*) FROM ${table}`);

const addRow = (table: string, monitorID: number, timestamp: number) =>
    store.exec(`INSERT INTO ${table} (monitor_id, timestamp, ping, up, down) VALUES (?, ?, 1, 1, 0)`, [
        monitorID,
        timestamp,
    ]);

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-heartbeats-"));
    store = new SQLiteStore();
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, 'one', 1), (2, 'two', 1)");
    await store.exec("INSERT INTO monitor (id, name, user_id) VALUES (1, 'a', 1), (2, 'b', 1), (3, 'c', 2)");
    runtime = ManagedRuntime.make(heartbeatLayer(store));
});

afterEach(async () => {
    setSystemTime();
    await runtime.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

describe("the turn of a monitor", () => {
    test("goes to the calls in their order, and other monitors do not wait", () =>
        run(
            Effect.gen(function* () {
                const order: Array<string> = [];
                const gate = yield* Deferred.make<void>();
                const step = (name: string) => Effect.sync(() => order.push(name));
                const first = yield* Effect.forkChild(inTurn(1, Effect.andThen(Deferred.await(gate), step("first"))), {
                    startImmediately: true,
                });
                const second = yield* Effect.forkChild(inTurn(1, step("second")), { startImmediately: true });
                const third = yield* Effect.forkChild(inTurn(1, step("third")), { startImmediately: true });
                yield* inTurn(2, step("other monitor"));
                yield* Deferred.succeed(gate, undefined);
                yield* Fiber.joinAll([first, second, third]);
                expect(order).toEqual(["other monitor", "first", "second", "third"]);
            })
        ));

    test.each([
        { name: "a failure", work: Effect.fail("no") },
        { name: "a defect", work: Effect.die("no") },
        {
            name: "a defect while the work is made",
            work: Effect.suspend((): Effect.Effect<void> => {
                throw new Error("no");
            }),
        },
    ])("ends with $name", ({ work }) =>
        run(
            Effect.gen(function* () {
                expect(Exit.isFailure(yield* Effect.exit(inTurn(1, work)))).toBe(true);
                expect(yield* inTurn(1, Effect.succeed("next"))).toBe("next");
            })
        )
    );

    test("ends with an interruption, and a call that is interrupted while it waits never starts", () =>
        run(
            Effect.gen(function* () {
                const order: Array<string> = [];
                const step = (name: string) => Effect.sync(() => order.push(name));
                const running = yield* Effect.forkChild(inTurn(1, Effect.never), { startImmediately: true });
                const [left, second, third] = [
                    yield* Effect.forkChild(inTurn(1, step("left")), { startImmediately: true }),
                    yield* Effect.forkChild(inTurn(1, step("second")), { startImmediately: true }),
                    yield* Effect.forkChild(inTurn(1, step("third")), { startImmediately: true }),
                ];
                yield* Fiber.interrupt(left);
                expect(order).toEqual([]);
                yield* Fiber.interrupt(running);
                yield* Fiber.joinAll([second, third]);
                expect(order).toEqual(["second", "third"]);
            })
        ));

    test("does not put a transaction around the work", () =>
        run(
            Heartbeats.use((heartbeats) =>
                heartbeats.exclusively(1, (beats) =>
                    Effect.gen(function* () {
                        yield* beats.record(beat({ msg: "kept" }));
                        expect((yield* beats.latest)?.msg).toBe("kept");
                        return yield* Effect.fail("later step");
                    })
                )
            ).pipe(
                Effect.exit,
                Effect.andThen(Effect.promise(messages)),
                Effect.map((stored) => expect(stored).toEqual([{ monitor_id: 1, msg: "kept" }]))
            )
        ));
});

describe("a recorded beat", () => {
    test("comes back with what the database added, and the given object stays as it is", async () => {
        const given = Object.freeze(beat({ status: DOWN, important: true, down_count: 2 }));
        const recorded = await run(
            Heartbeats.use((heartbeats) => heartbeats.exclusively(1, (beats) => beats.record(given)))
        );
        expect(recorded).toEqual({ ...given, id: 1, monitor_id: 1, end_time: expect.any(String) });
        expect(await store.getAll("SELECT * FROM heartbeat")).toEqual([
            {
                id: 1,
                monitor_id: 1,
                status: DOWN,
                important: 1,
                time: given.time,
                end_time: recorded.end_time,
                msg: "OK",
                ping: 10,
                duration: 0,
                down_count: 2,
                retries: 0,
                response: null,
            },
        ]);
    });

    test.each(["heartbeat", "stat_daily", "stat_hourly", "stat_minutely"])(
        "is stored nowhere if %s cannot be written",
        async (table) => {
            await run(record(1));
            await store.exec(
                `CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`
            );
            expect(Exit.isFailure(await runtime.runPromiseExit(record(1, { status: DOWN })))).toBe(true);
            expect(await run(uptimeToday(1))).toBe(1);
            expect(await countOf("heartbeat")).toBe(1);

            await store.exec("DROP TRIGGER refuse");
            await run(record(1, { status: DOWN }));
            expect(await run(uptimeToday(1))).toBe(0.5);
            expect(await store.getAll("SELECT up, down FROM stat_daily")).toEqual([{ up: 1, down: 1 }]);
        }
    );

    test.each(["heartbeat", "stat_daily", "stat_hourly", "stat_minutely"])(
        "a first beat that cannot be written to %s leaves nothing behind",
        async (table) => {
            await store.exec(
                `CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`
            );
            expect(Exit.isFailure(await runtime.runPromiseExit(record(1, { status: DOWN })))).toBe(true);
            for (const name of ["heartbeat", "stat_daily", "stat_hourly", "stat_minutely"]) {
                expect(await countOf(name)).toBe(0);
            }

            await store.exec("DROP TRIGGER refuse");
            await run(record(1));
            expect(await run(uptimeToday(1))).toBe(1);
        }
    );

    test.each([
        ["a beat", record(1, { status: DOWN })],
        [
            "a first read of changed statistics",
            Effect.gen(function* () {
                yield* Heartbeats.use(({ reset }) => reset);
                yield* Sqlite.use(({ exec }) => exec("UPDATE stat_daily SET up = 0, down = 1"));
                expect(yield* uptimeToday(1)).toBe(0);
            }),
        ],
    ])("%s that is undone does not stay in memory", async (_name, work) => {
        await run(record(1));
        const undone = Sqlite.use(({ transaction }) => transaction(Effect.andThen(work, Effect.fail("later step"))));
        expect(await run(Effect.flip(undone))).toBe("later step");
        expect(await run(uptimeToday(1))).toBe(1);
        expect(await countOf("heartbeat")).toBe(1);
    });

    test("continues the stored statistics after a restart and after a reset", async () => {
        await run(record(1));
        const restarted = ManagedRuntime.make(heartbeatLayer(store));
        await restarted.runPromise(record(1, { status: DOWN }));
        await restarted.dispose();

        expect(await run(uptimeToday(1))).toBe(1);
        await run(Heartbeats.use(({ reset }) => reset));
        expect(await run(uptimeToday(1))).toBe(0.5);
    });

    test("counts when additional statistics are unreadable", async () => {
        await run(record(1));
        await store.exec("UPDATE stat_daily SET extras = 'no JSON'");
        await run(Heartbeats.use(({ reset }) => reset));
        await run(record(1, { status: DOWN }));
        expect(await store.getAll("SELECT up, down, extras FROM stat_daily")).toEqual([
            { up: 1, down: 1, extras: null },
        ]);
    });
});

describe("stored statistics", () => {
    const NOW = Date.UTC(2030, 0, 1, 12, 30, 15, 7);
    const DAY = 86_400;

    test("lose the minutes after a day and the hours after 30 days, but never the days", async () => {
        setSystemTime(NOW);
        const minute = Date.UTC(2030, 0, 1, 12, 30) / 1000;
        const hour = Date.UTC(2030, 0, 1, 12) / 1000;
        const tables = [
            { table: "stat_minutely", current: minute, oldest: minute - DAY, unit: 60, keepsOld: false },
            { table: "stat_hourly", current: hour, oldest: hour - 30 * DAY, unit: 3600, keepsOld: false },
            { table: "stat_daily", current: hour - 12 * 3600, oldest: hour - 400 * DAY, unit: DAY, keepsOld: true },
        ];
        for (const { table, oldest, unit } of tables) {
            await addRow(table, 1, oldest - unit);
            await addRow(table, 1, oldest);
            await addRow(table, 2, oldest - unit);
        }

        const recorded = await run(record(1));

        expect(recorded.end_time).toBe("2030-01-01 12:30:15.007");
        for (const { table, current, oldest, unit, keepsOld } of tables) {
            const stored = await store.getAll(
                `SELECT monitor_id, timestamp FROM ${table} ORDER BY monitor_id, timestamp`
            );
            expect(stored).toEqual([
                ...(keepsOld ? [{ monitor_id: 1, timestamp: oldest - unit }] : []),
                { monitor_id: 1, timestamp: oldest },
                { monitor_id: 1, timestamp: current },
                { monitor_id: 2, timestamp: oldest - unit },
            ]);
        }
    });

    test("of a full year lose the oldest day in memory when a new one starts", async () => {
        const today = Date.UTC(2030, 0, 1) / 1000;
        await store.exec(
            `WITH RECURSIVE past (day) AS (SELECT 364 UNION ALL SELECT day - 1 FROM past WHERE day > 0)
             INSERT INTO stat_daily (monitor_id, timestamp, ping, up, down) SELECT 1, ? - day * ?, 1, 1, 0 FROM past`,
            [today, DAY]
        );
        const days = Heartbeats.use((heartbeats) => heartbeats.chart(1, "day", 366));
        setSystemTime(NOW);
        expect(await run(days)).toHaveLength(365);

        setSystemTime(NOW + DAY * 1000);
        await run(record(1));
        expect((await run(days)).map(({ timestamp }) => timestamp)).toEqual(
            Array.from({ length: 365 }, (_, day) => today + DAY - day * DAY)
        );
    });

    test("stay in memory only for the monitors that were used last", async () => {
        const limited = ManagedRuntime.make(heartbeatLayer(store, 2));
        for (const monitorID of [1, 2]) {
            await limited.runPromise(record(monitorID));
        }
        await limited.runPromise(uptimeToday(1));
        await limited.runPromise(record(3));
        await store.exec("UPDATE stat_daily SET up = 0, down = 1");

        const read: Array<number> = [];
        for (const monitorID of [1, 3, 2]) {
            read.push(await limited.runPromise(uptimeToday(monitorID)));
        }
        await limited.dispose();
        expect(read).toEqual([1, 1, 0]);
    });
});

describe("clearing", () => {
    test.each([
        { name: "a monitor", clear: Heartbeats.use((heartbeats) => heartbeats.clearMonitor(1, 1)), left: [2, 3] },
        { name: "an account", clear: Heartbeats.use((heartbeats) => heartbeats.clearAll(1)), left: [3] },
    ])("$name waits for its turn and forgets the uptime", ({ clear, left }) =>
        run(
            Effect.gen(function* () {
                yield* Effect.forEach([1, 2, 3], (monitorID) => record(monitorID));
                const gate = yield* Deferred.make<void>();
                const writing = yield* Effect.forkChild(
                    Heartbeats.use((heartbeats) =>
                        heartbeats.exclusively(1, (beats) =>
                            Effect.andThen(Deferred.await(gate), beats.record(beat({ msg: "late" })))
                        )
                    ),
                    { startImmediately: true }
                );
                const clearing = yield* Effect.forkChild(clear, { startImmediately: true });
                const after = yield* Effect.forkChild(uptimeAfterTurn, { startImmediately: true });
                expect(yield* Effect.promise(() => countOf("heartbeat"))).toBe(3);
                yield* Deferred.succeed(gate, undefined);
                yield* Fiber.join(writing);
                yield* Fiber.join(clearing);
                expect(yield* Fiber.join(after)).toBe(0);
                const stored = yield* Effect.promise(messages);
                expect(stored).toEqual(left.map((monitor_id) => ({ monitor_id, msg: "OK" })));
                for (const table of ["stat_daily", "stat_hourly", "stat_minutely"]) {
                    expect(yield* Effect.promise(() => countOf(table))).toBe(left.length);
                }
            })
        )
    );
    const uptimeAfterTurn = Effect.andThen(inTurn(1, Effect.void), uptimeToday(1));

    test("two clears of an account do not block each other", () =>
        run(
            Effect.gen(function* () {
                yield* Effect.forEach([1, 2], (monitorID) => record(monitorID));
                const clear = Heartbeats.use((heartbeats) => heartbeats.clearAll(1));
                yield* Effect.all([clear, record(2), clear, record(1), clear], { concurrency: "unbounded" });
                expect(yield* Effect.promise(() => countOf("heartbeat"))).toBe(0);
            })
        ));

    test("refuses the monitor of another account without waiting for its turn", () =>
        run(
            Effect.gen(function* () {
                yield* record(1);
                yield* Effect.forkChild(inTurn(1, Effect.never), { startImmediately: true });
                const refusal = yield* Effect.flip(Heartbeats.use((heartbeats) => heartbeats.clearMonitor(2, 1)));
                expect(refusal).toMatchObject({
                    _tag: "HeartbeatsNotOwned",
                    message: "You do not own this monitor.",
                });
                expect(yield* Effect.promise(() => countOf("heartbeat"))).toBe(1);
            })
        ));
});

describe("reading beats", () => {
    test("the latest by time is not the one stored last after the clock was set back", async () => {
        await run(record(1, { time: "2030-01-01 12:00:00.000", msg: "later time" }));
        await run(record(1, { time: "2030-01-01 11:00:00.000", msg: "stored last" }));
        expect((await repository((beats) => beats.latest(1)))?.msg).toBe("later time");
        expect((await repository((beats) => beats.lastStored(1)))?.msg).toBe("stored last");
        expect(await repository((beats) => beats.latest(2))).toBeUndefined();
        expect(await repository((beats) => beats.lastStored(2))).toBeUndefined();
    });

    test("the last change to down leaves out other beats", async () => {
        expect(await repository((beats) => beats.lastDownTime(1))).toBeUndefined();
        await run(record(1, { status: DOWN, important: true, time: "2030-01-01 10:00:00.000" }));
        await run(record(1, { status: DOWN, important: true, time: "2030-01-01 11:00:00.000" }));
        await run(record(1, { status: DOWN, time: "2030-01-01 12:00:00.000" }));
        await run(record(1, { status: UP, important: true, time: "2030-01-01 13:00:00.000" }));
        await run(record(2, { status: DOWN, important: true, time: "2030-01-01 14:00:00.000" }));
        expect(await repository((beats) => beats.lastDownTime(1))).toBe("2030-01-01 11:00:00.000");
    });

    test("a list holds the last beats, the oldest first", async () => {
        for (const hour of ["10", "12", "11"]) {
            await run(record(1, { time: `2030-01-01 ${hour}:00:00.000`, msg: hour }));
        }
        const list = await repository((beats) => beats.list(1, 2));
        expect(list.map(({ msg }) => msg)).toEqual(["11", "12"]);
    });

    test("the last hours and the changes belong to the account", async () => {
        const now = Date.UTC(2030, 0, 1, 12, 30);
        await run(record(1, { time: "2030-01-01 10:00:00.000", msg: "old", important: true }));
        await run(record(1, { time: "2030-01-01 12:00:00.000", msg: "new", important: true }));
        await run(record(2, { time: "2030-01-01 11:00:00.000", msg: "other monitor", important: true }));
        await run(record(3, { msg: "other account", important: true }));

        expect(text(await repository((beats) => beats.recentForOwner(1, 1, 1, now)))).toEqual(["new"]);
        expect(await repository((beats) => beats.recentForOwner(2, 1, 1, now))).toEqual([]);
        expect(await repository((beats) => beats.importantCount(1, null))).toBe(3);
        expect(await repository((beats) => beats.importantCount(1, 1))).toBe(2);
        expect(await repository((beats) => beats.importantCount(2, 1))).toBe(0);
        expect(text(await repository((beats) => beats.importantPage(1, null, 0, 2)))).toEqual(["new", "other monitor"]);
        expect(text(await repository((beats) => beats.importantPage(1, null, 2, 2)))).toEqual(["old"]);
        expect(text(await repository((beats) => beats.importantPage(1, 2, 0, 9)))).toEqual(["other monitor"]);
    });
});
