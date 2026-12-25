import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as TestClock from "effect/testing/TestClock";
import { layerLoggingWith } from "@/server/services/logging";
import { MonitorLifecycle, MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import { LoadedMonitor } from "@/server/services/monitor-runner";
import type { StartOptions } from "@/server/services/monitor-runner";
import { fakeRunnerLayer } from "@/../test/monitor-checks";
import { Sqlite } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const user = 1;
const stranger = 2;

let directory: string;
let store: SQLiteStore;
/** What the runner was asked to do, in order. */
let calls: Array<string>;
let delays: Array<number>;
let logged: Array<string>;
/** The stop of these monitors waits, as it does for a check whose alert is slow. */
let slowStops: Map<number, Deferred.Deferred<void>>;
let failingLoads: Set<number>;
let failingStops: Set<number>;
let failingStarts: Set<number>;
let isShuttingDown: () => boolean;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-lifecycle-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    for (const id of [user, stranger]) {
        await store.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, 'unused', 1)", [
            id,
            `user ${id}`,
        ]);
    }
    calls = [];
    delays = [];
    logged = [];
    slowStops = new Map();
    failingLoads = new Set();
    failingStops = new Set();
    failingStarts = new Set();
});

afterEach(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const add = (id: number, { type = "http", parent = null as number | null, active = 1, owner = user } = {}) =>
    Effect.promise(() =>
        store.exec("INSERT INTO monitor (id, name, type, parent, active, user_id) VALUES (?, ?, ?, ?, ?, ?)", [
            id,
            `monitor ${id}`,
            type,
            parent,
            active,
            owner,
        ])
    );

const setActive = (id: number, active: number) =>
    Effect.promise(() => store.exec("UPDATE monitor SET active = ? WHERE id = ?", [active, id]));

const stored = Effect.promise(async () => {
    const rows = await store.getAll("SELECT id, active FROM monitor ORDER BY id");
    return Object.fromEntries(rows.map(({ id, active }) => [String(id), active]));
});

async function load(where: string, params: Array<number> = []) {
    const rows = await store.getAll(`SELECT id, user_id, active FROM monitor WHERE ${where} ORDER BY id`, params);
    return rows.map(
        ({ id, user_id: owner, active }) =>
            new LoadedMonitor({
                id: Number(id),
                user_id: Number(owner),
                active: Number(active),
                interval: 60,
                type: "http",
                normalizeRuntimeConfig: () => {},
            })
    );
}

const runner = {
    async load(id: number) {
        if (failingLoads.has(id)) {
            throw new Error("disk I/O error");
        }
        const [monitor] = await load("id = ?", [id]);
        return monitor;
    },
    async start(monitor: LoadedMonitor, options: StartOptions) {
        calls.push(`start ${monitor.id}`);
        if (failingStarts.has(monitor.id)) {
            throw new Error("not started");
        }
        delays.push(options.firstDelay);
        monitor.isStop = false;
        ({ isShuttingDown } = options);
    },
    async stop(monitor: LoadedMonitor) {
        calls.push(`stop ${monitor.id}`);
        monitor.isStop = true;
        if (failingStops.has(monitor.id)) {
            throw new Error("not stopped");
        }
        const slow = slowStops.get(monitor.id);
        if (slow) {
            await Effect.runPromise(Deferred.await(slow));
            calls.push(`stopped ${monitor.id}`);
        }
    },
};

const makeLayer = () =>
    MonitorLifecycle.layer.pipe(
        Layer.provide(Sqlite.layerFromStore(store)),
        Layer.provide(fakeRunnerLayer(runner)),
        Layer.provideMerge(layerLoggingWith((...parts) => logged.push(parts.join(" ")))),
        Layer.provideMerge(TestClock.layer())
    );

const run = <A, E>(use: (lifecycle: MonitorLifecycle["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(MonitorLifecycle.use(use).pipe(Effect.provide(makeLayer())));

/** Lets everything run that does not wait for a slow stop or the clock. */
const settle = Effect.promise(() => Bun.sleep(20));

const slowStop = (id: number) =>
    Effect.map(Deferred.make<void>(), (end) => {
        slowStops.set(id, end);
        return Effect.suspend(() => {
            slowStops.delete(id);
            return Deferred.succeed(end, undefined);
        });
    });

const fork = <A, E>(effect: Effect.Effect<A, E>) => Effect.forkChild(effect, { startImmediately: true });

test("the changes of a monitor wait for each other, and other monitors do not wait for them", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* add(2);
            yield* lifecycle.start(user, 1);
            const release = yield* slowStop(1);
            const pausing = yield* fork(lifecycle.pause(user, 1));
            yield* settle;
            const fibers = [
                pausing,
                yield* fork(
                    lifecycle.change(user, 1, ({ restart }) =>
                        Effect.andThen(
                            Effect.sync(() => calls.push("edit 1")),
                            restart
                        )
                    )
                ),
                yield* fork(lifecycle.remove(user, 1)),
            ];
            yield* settle;
            yield* lifecycle.start(user, 2);
            expect(calls).toEqual(["start 1", "stop 1", "start 2"]);
            yield* release;
            yield* Effect.forEach(fibers, Fiber.join);
            // The edit starts it again, and only then it is removed.
            expect(calls.slice(3)).toEqual(["stopped 1", "edit 1", "stop 1", "start 1", "stop 1"]);
            expect(yield* stored).toEqual({ 2: 1 });
            expect((yield* lifecycle.loaded).map(({ id }) => id)).toEqual([2]);
        })
    ));

test("a change that fails reports it and lets the next one run", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            failingLoads.add(1);
            const release = yield* Deferred.make<void>();
            const first = yield* fork(lifecycle.change(user, 1, () => Deferred.await(release)));
            const failing = yield* fork(Effect.flip(lifecycle.start(user, 1)));
            const next = yield* fork(lifecycle.pause(user, 1));
            yield* settle;
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(first);
            expect(yield* Fiber.join(failing)).toMatchObject({ _tag: "MonitorRunError", message: "disk I/O error" });
            yield* Fiber.join(next);
            expect(yield* stored).toEqual({ 1: 0 });
        })
    ));

test("an interrupted change runs to its end before the next one starts", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            const release = yield* slowStop(1);
            const pausing = yield* fork(lifecycle.pause(user, 1));
            yield* settle;
            yield* fork(Fiber.interrupt(pausing));
            const starting = yield* fork(lifecycle.start(user, 1));
            yield* settle;
            expect(calls).toEqual(["start 1", "stop 1"]);
            yield* release;
            yield* Fiber.join(starting);
            expect(calls).toEqual(["start 1", "stop 1", "stopped 1", "stop 1", "start 1"]);
        })
    ));

test("only the owner can start, pause or remove a monitor", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            for (const change of [
                lifecycle.start(stranger, 1),
                lifecycle.pause(stranger, 1),
                lifecycle.start(user, 9),
            ]) {
                expect(yield* Effect.flip(change)).toMatchObject({
                    _tag: "MonitorNotOwned",
                    message: "You do not own this monitor.",
                });
            }
            yield* lifecycle.remove(stranger, 1);
            expect(calls).toEqual(["start 1"]);
            expect(yield* stored).toEqual({ 1: 1 });
        })
    ));

test("a group goes after what is below it, and nothing below another type, in another group or account", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1, { type: "group" });
            yield* add(2, { type: "group", parent: 1 });
            yield* add(3, { parent: 2 });
            yield* add(4, { parent: 1 });
            yield* add(5, { parent: 4 });
            yield* add(6, { parent: 1, owner: stranger });
            for (const id of [1, 2, 3, 4, 5]) {
                yield* lifecycle.start(user, id);
            }
            calls = [];
            expect(yield* lifecycle.removeFromGroup(stranger, 1, 2)).toEqual([]);
            expect(yield* lifecycle.removeFromGroup(user, 1, 3)).toEqual([]);
            expect(yield* lifecycle.removeFromGroup(user, 1, 6)).toEqual([]);
            expect(calls).toEqual([]);
            expect(yield* lifecycle.removeFromGroup(user, 1, 2)).toEqual([3, 2]);
            expect(yield* lifecycle.removeFromGroup(user, 1, 4)).toEqual([4]);
            expect(calls).toEqual(["stop 3", "stop 2", "stop 4"]);
            expect(Object.keys(yield* stored)).toEqual(["1", "5", "6"]);
        })
    ));

test("a monitor that a change before the delete has moved out of the group stays", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1, { type: "group" });
            yield* add(2, { type: "group", parent: 1 });
            yield* add(3, { parent: 2 });
            yield* add(4, { parent: 2 });
            yield* lifecycle.start(user, 3);
            const release = yield* slowStop(3);
            const move = (id: number) =>
                lifecycle.change(user, id, ({ restart }) =>
                    Effect.andThen(
                        restart,
                        Effect.promise(() => store.exec("UPDATE monitor SET parent = NULL WHERE id = ?", [id]))
                    )
                );
            const moving = yield* fork(move(3));
            yield* settle;
            const removing = yield* fork(lifecycle.removeFromGroup(user, 1, 2));
            yield* settle;
            // Nothing waits for the delete while the delete waits.
            yield* lifecycle.pause(user, 2);
            yield* lifecycle.pause(user, 4);
            yield* release;
            yield* Fiber.join(moving);
            expect(yield* Fiber.join(removing)).toEqual([4, 2]);
            expect(yield* stored).toEqual({ 1: 1, 3: 1 });
        })
    ));

test("a paused group puts its monitors to sleep, and a resumed one wakes them after their last check", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1, { type: "group" });
            for (const id of [2, 3, 4]) {
                yield* add(id, { parent: 1 });
                yield* lifecycle.start(user, id);
            }
            yield* lifecycle.pause(user, 4);
            yield* setActive(1, 0);
            yield* lifecycle.refresh([2, 3, 4]);
            expect((yield* lifecycle.loaded).map(({ isAsleep }) => isAsleep)).toEqual([true, true, false]);

            yield* setActive(1, 1);
            const release = yield* slowStop(2);
            calls = [];
            delays = [];
            yield* lifecycle.refresh([2, 3, 4]);
            const pausing = yield* fork(lifecycle.pause(user, 3));
            yield* settle;
            expect(calls).toEqual(["stop 2", "stop 3", "start 3", "stop 3"]);
            yield* release;
            yield* Fiber.join(pausing);
            yield* settle;
            expect(calls.slice(4)).toEqual(["stopped 2", "start 2"]);
            const [later, first] = delays;
            expect(first).toBe(0);
            expect(later).toBeGreaterThanOrEqual(300);
            expect(later).toBeLessThanOrEqual(1000);
        })
    ));

test("a monitor that cannot be woken is logged", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            const [monitor] = yield* lifecycle.loaded;
            monitor.isAsleep = true;
            failingLoads.add(1);
            yield* lifecycle.refresh([1, 9]);
            yield* settle;
            expect(logged.filter((line) => line.startsWith("monitor error Monitor 1 did not start"))).toHaveLength(1);
        })
    ));

test("a server start starts the active monitors one after the other, and leaves out what changed meanwhile", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3, 4, 5, 6]) {
                yield* add(id, { active: id === 2 ? 0 : 1 });
            }
            failingLoads.add(1);
            const starting = yield* fork(lifecycle.startAll);
            yield* settle;
            expect(calls).toEqual([]);
            expect(logged.filter((line) => line.includes("Monitor 1 did not start"))).toHaveLength(1);
            failingLoads.clear();
            yield* lifecycle.pause(user, 3);
            yield* lifecycle.remove(user, 4);
            yield* lifecycle.start(user, 5);
            expect(calls).toEqual(["start 5"]);
            // Four pauses of 300 ms to 1 s come before the last one.
            yield* TestClock.adjust(1199);
            yield* settle;
            expect(calls).toEqual(["start 5", "start 1"]);
            for (let step = 0; step < 4; step++) {
                yield* TestClock.adjust(1000);
                yield* settle;
            }
            yield* TestClock.adjust(1000);
            yield* Fiber.join(starting);
            expect(calls).toEqual(["start 5", "start 1", "start 6"]);
        })
    ));

const pass = (seconds: number) =>
    Effect.forEach(
        Array.from({ length: seconds }),
        () =>
            Effect.andThen(
                TestClock.adjust(1000),
                Effect.promise(() => Bun.sleep(2))
            ),
        { discard: true }
    );

const execute = (sql: string) => Effect.promise(() => store.exec(sql));
/** Lets nobody write to the monitors, like another program that holds a lock. */
const refuse = (operation: "UPDATE" | "DELETE") =>
    execute(`CREATE TRIGGER refuse BEFORE ${operation} ON monitor BEGIN SELECT RAISE(ABORT, 'locked'); END`);
const allow = execute("DROP TRIGGER refuse");
const hideColumn = (name: string) => execute(`ALTER TABLE monitor RENAME COLUMN ${name} TO hidden`);
const showColumn = (name: string) => execute(`ALTER TABLE monitor RENAME COLUMN hidden TO ${name}`);
const failLoads = Effect.sync(() => failingLoads.add(1));
const allowLoads = Effect.sync(() => failingLoads.clear());

const starts = () => calls.filter((call) => call === "start 1").length;
const failures = () => logged.filter((line) => line.includes("Monitor 1 did not start"));

type Change = (lifecycle: MonitorLifecycle["Service"]) => Effect.Effect<unknown, unknown>;
const restart: Change = (lifecycle) => lifecycle.change(user, 1, (inOwnTurn) => inOwnTurn.restart);

test.each<[string, Change, Effect.Effect<unknown>, Effect.Effect<unknown>]>([
    ["a resume cannot load", (lifecycle) => lifecycle.start(user, 1), failLoads, allowLoads],
    ["an edit cannot load", restart, failLoads, allowLoads],
    ["an edit cannot mark as active", restart, refuse("UPDATE"), allow],
    ["cannot be deleted", (lifecycle) => lifecycle.remove(user, 1), refuse("DELETE"), allow],
    [
        "a clearing cannot start again",
        (lifecycle) => Effect.flatten(lifecycle.suspend()),
        Effect.sync(() => failingStarts.add(1)),
        Effect.sync(() => failingStarts.clear()),
    ],
])("an active monitor that %s is tried again until it runs", (_name, change, fail, recover) =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            yield* fail;
            expect(Exit.isFailure(yield* Effect.exit(change(lifecycle)))).toBe(true);
            yield* pass(4);
            yield* recover;
            yield* pass(10);
            const [monitor] = yield* lifecycle.loaded;
            expect(monitor.isStop).toBe(false);
            expect(calls.at(-1)).toBe("start 1");
            expect(failures()).toHaveLength(1);
            expect(logged.join("\n")).toContain("monitor info Monitor 1 runs after");
            const { length } = calls;
            yield* pass(40);
            expect(calls).toHaveLength(length);
        })
    )
);

test("the pauses between the tries grow, and the log has one failure a minute", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            failingStarts.add(1);
            yield* Effect.exit(lifecycle.start(user, 1));
            calls = [];
            const triedAt: Array<number> = [];
            for (let second = 1; second <= 110; second++) {
                const before = starts();
                yield* pass(1);
                if (starts() > before) {
                    triedAt.push(second);
                }
            }
            expect(triedAt).toEqual([1, 3, 8, 18, 48, 78, 108]);
            expect(failures()).toHaveLength(2);
        })
    ));

test.each([true, false])("a monitor is tried again at least once in its interval, loaded before: %p", (wasLoaded) =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* execute("UPDATE monitor SET interval = 3");
            if (wasLoaded) {
                yield* lifecycle.start(user, 1);
                const [{ model }] = yield* lifecycle.loaded;
                model.interval = 3;
            }
            yield* failLoads;
            yield* Effect.exit(lifecycle.start(user, 1));
            yield* pass(10);
            yield* allowLoads;
            calls = [];
            yield* pass(3);
            expect(starts()).toBe(1);
        })
    )
);

test("a new monitor runs although its first start could not read the database", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* hideColumn("user_id");
            expect(yield* Effect.flip(lifecycle.start(user, 1))).toMatchObject({ _tag: "SqliteError" });
            yield* showColumn("user_id");
            expect(calls).toEqual([]);
            yield* pass(1);
            expect(calls).toEqual(["start 1"]);
        })
    ));

test("a request that cannot read the owner leaves a running monitor alone", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            yield* hideColumn("user_id");
            yield* Effect.flip(lifecycle.start(stranger, 1));
            yield* showColumn("user_id");
            yield* pass(5);
            expect(calls).toEqual(["start 1"]);
        })
    ));

test.each<[string, Change]>([
    ["paused", (lifecycle) => lifecycle.pause(user, 1)],
    ["deleted", (lifecycle) => lifecycle.remove(user, 1)],
    ["started", (lifecycle) => lifecycle.start(user, 1)],
    ["unloaded", ({ unload }) => unload],
    ["left alone by a shutdown", ({ beginShutdown }) => beginShutdown],
])("a monitor that is %s before the next try is not tried again", (_name, change) =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* failLoads;
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* allowLoads;
            yield* change(lifecycle);
            calls = [];
            const reading = spyOn(store, "getAll");
            yield* pass(40);
            expect(calls).toEqual([]);
            expect(reading).not.toHaveBeenCalled();
        })
    )
);

test("the timer of an earlier failure does not use up a later try", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* failLoads;
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* TestClock.adjust(500);
            // The second failure waits two seconds from now.
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* allowLoads;
            yield* TestClock.adjust(1900);
            yield* settle;
            expect(starts()).toBe(0);
            yield* TestClock.adjust(100);
            yield* settle;
            expect(starts()).toBe(1);
        })
    ));

test("a monitor that waits for another try does not start while the server is suspended", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* failLoads;
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* allowLoads;
            const resume = yield* lifecycle.suspend();
            yield* pass(40);
            expect(starts()).toBe(0);
            yield* resume;
            expect(starts()).toBe(1);
        })
    ));

test("no other try starts while the database waits for the stop of another monitor", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* add(2);
            yield* lifecycle.start(user, 2);
            yield* failLoads;
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* allowLoads;
            const release = yield* slowStop(2);
            const unloading = yield* fork(lifecycle.unload);
            yield* pass(40);
            expect(starts()).toBe(0);
            yield* release;
            yield* Fiber.join(unloading);
            yield* pass(40);
            expect(starts()).toBe(0);
            yield* lifecycle.reload;
            expect(starts()).toBe(1);
        })
    ));

test("a server that cannot read its monitors at the start tries again, and keeps what clients did meanwhile", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3, 4]) {
                yield* add(id, { active: id === 4 ? 0 : 1 });
            }
            yield* hideColumn("active");
            const starting = yield* fork(lifecycle.startAll);
            yield* settle;
            yield* showColumn("active");
            yield* lifecycle.start(user, 1);
            yield* lifecycle.start(user, 2);
            yield* lifecycle.pause(user, 2);
            yield* lifecycle.remove(user, 3);
            yield* lifecycle.start(user, 4);
            calls = [];
            yield* pass(10);
            yield* Fiber.join(starting);
            expect(calls).toEqual([]);
            expect(logged.filter((line) => line.includes("The list of monitors could not be read"))).toHaveLength(1);
            yield* lifecycle.pause(user, 1);
            expect((yield* lifecycle.loaded).filter(({ isStop }) => !isStop).map(({ id }) => id)).toEqual([4]);
            expect(logged.join("\n")).toMatch(/monitor info The list of monitors was read after \d+ failed tries/);
        })
    ));

test("a server that stops while it cannot read its monitors starts none", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* hideColumn("active");
            const starting = yield* fork(lifecycle.startAll);
            yield* settle;
            yield* lifecycle.beginShutdown;
            yield* showColumn("active");
            yield* pass(2);
            yield* Fiber.join(starting);
            expect(calls).toEqual([]);
        })
    ));

test("a start of the server ends when the database is replaced", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2]) {
                yield* add(id);
            }
            const starting = yield* fork(lifecycle.startAll);
            yield* settle;
            yield* lifecycle.unload;
            calls = [];
            yield* pass(2);
            yield* Fiber.join(starting);
            expect(calls).toEqual([]);
        })
    ));

test("a shutdown ends the start of the server after the monitor that it is at", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3]) {
                yield* add(id);
            }
            const starting = yield* fork(lifecycle.startAll);
            yield* settle;
            expect(calls).toEqual(["start 1"]);
            yield* lifecycle.beginShutdown;
            // The pause after the first monitor, but none for the others.
            yield* TestClock.adjust(1000);
            yield* Fiber.join(starting);
            expect(calls).toEqual(["start 1"]);
        })
    ));

test("a shutdown starts nothing more and stops the monitors by ID", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 10]) {
                yield* add(id);
            }
            for (const id of [10, 2, 1]) {
                yield* lifecycle.start(user, id);
            }
            expect(isShuttingDown()).toBe(false);
            const release = yield* slowStop(2);
            const restarting = yield* fork(lifecycle.start(user, 2));
            yield* settle;
            yield* lifecycle.beginShutdown;
            expect(isShuttingDown()).toBe(true);
            calls = [];
            const stopping = yield* fork(lifecycle.stopAll);
            yield* settle;
            expect(calls).toEqual(["stop 1", "stop 2"]);
            yield* release;
            yield* Fiber.join(stopping);
            yield* Fiber.join(restarting);
            expect(calls.filter((call) => !call.startsWith("stopped"))).toEqual(["stop 1", "stop 2", "stop 10"]);
        })
    ));

test("a shutdown stops the monitors after one that could not be stopped, and fails", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3]) {
                yield* add(id);
                yield* lifecycle.start(user, id);
            }
            failingStops.add(1);
            calls = [];
            const exit = yield* Effect.exit(lifecycle.stopAll);
            expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(new Error("not stopped"));
            expect(calls).toEqual(["stop 1", "stop 2", "stop 3"]);
        })
    ));

test("a suspended server starts the same monitors again, but no paused one", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2]) {
                yield* add(id);
                yield* lifecycle.start(user, id);
            }
            yield* lifecycle.pause(user, 2);
            const before = yield* lifecycle.loaded;
            expect(before.map(({ active }) => active)).toEqual([1, 0]);
            calls = [];
            const resume = yield* lifecycle.suspend();
            expect(calls).toEqual(["stop 1"]);
            yield* resume;
            expect(calls).toEqual(["stop 1", "start 1"]);
            expect(yield* lifecycle.loaded).toEqual(before);
        })
    ));

test("only the selected monitors are suspended, without waiting for a change of another one", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* add(2, { owner: stranger });
            yield* lifecycle.start(user, 1);
            yield* lifecycle.start(stranger, 2);
            const release = yield* slowStop(2);
            const pausing = yield* fork(lifecycle.pause(stranger, 2));
            yield* settle;
            calls = [];
            const resume = yield* lifecycle.suspend((monitor) => monitor.user_id === user);
            yield* resume;
            expect(calls).toEqual(["stop 1", "start 1"]);
            yield* release;
            yield* Fiber.join(pausing);
        })
    ));

test("a suspended server starts no monitor again that was replaced or removed meanwhile", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3]) {
                yield* add(id);
                yield* lifecycle.start(user, id);
            }
            const resume = yield* lifecycle.suspend();
            yield* lifecycle.start(user, 1);
            yield* lifecycle.remove(user, 2);
            calls = [];
            yield* resume;
            expect(calls).toEqual(["start 3"]);
        })
    ));

test("a monitor that a waiting change starts is suspended as well", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            const saved = yield* Deferred.make<void>();
            const changing = yield* fork(
                lifecycle.change(user, 1, ({ restart }) => Effect.andThen(Deferred.await(saved), restart))
            );
            const suspending = yield* fork(lifecycle.suspend());
            yield* settle;
            expect(calls).toEqual([]);
            yield* Deferred.succeed(saved, undefined);
            yield* Fiber.join(changing);
            const resume = yield* Fiber.join(suspending);
            expect(calls).toEqual(["start 1", "stop 1"]);
            yield* resume;
            expect(calls).toEqual(["start 1", "stop 1", "start 1"]);
        })
    ));

test("a server that cannot be suspended starts again what it has stopped", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2]) {
                yield* add(id);
                yield* lifecycle.start(user, id);
            }
            failingStops.add(2);
            calls = [];
            expect(Exit.isFailure(yield* Effect.exit(lifecycle.suspend()))).toBe(true);
            expect([...calls].sort()).toEqual(["start 1", "start 2", "stop 1", "stop 2"]);
        })
    ));

test("a suspended server starts the other monitors again after one that fails", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3]) {
                yield* add(id);
                yield* lifecycle.start(user, id);
            }
            const resume = yield* lifecycle.suspend();
            failingStarts.add(1);
            calls = [];
            const exit = yield* Effect.exit(resume);
            expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(new Error("not started"));
            expect(calls.filter((call) => call.startsWith("start")).sort()).toEqual(["start 1", "start 2", "start 3"]);
        })
    ));

test("a suspension that fails reports the stop, not a restart", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2]) {
                yield* add(id);
                yield* lifecycle.start(user, id);
            }
            failingStops.add(2);
            failingStarts.add(1);
            const exit = yield* Effect.exit(lifecycle.suspend());
            expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toEqual(new Error("not stopped"));
        })
    ));

test("a change is announced before the next one of the monitor begins", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            for (const change of [lifecycle.start, lifecycle.pause]) {
                calls = [];
                const sending = yield* Deferred.make<void>();
                const sent = yield* Deferred.make<void>();
                const announce = Effect.gen(function* () {
                    yield* Deferred.succeed(sending, undefined);
                    yield* Deferred.await(sent);
                    calls.push("announced");
                });
                const changing = yield* fork(change(user, 1, announce));
                yield* Deferred.await(sending);
                const next = yield* fork(lifecycle.change(user, 1, () => Effect.sync(() => calls.push("next change"))));
                yield* settle;
                yield* Deferred.succeed(sent, undefined);
                yield* Fiber.join(changing);
                yield* Fiber.join(next);
                expect(calls.slice(-2)).toEqual(["announced", "next change"]);
            }
        })
    ));

test("a monitor that was woken up twice behind another change starts once", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1, { type: "group", active: 0 });
            yield* add(2, { parent: 1 });
            yield* lifecycle.start(user, 2);
            yield* lifecycle.refresh([2]);
            const end = yield* Deferred.make<void>();
            const changing = yield* fork(lifecycle.change(user, 2, () => Deferred.await(end)));
            yield* settle;
            yield* setActive(1, 1);
            calls = [];
            yield* lifecycle.refresh([2]);
            yield* lifecycle.refresh([2]);
            yield* Deferred.succeed(end, undefined);
            yield* Fiber.join(changing);
            yield* settle;
            expect(calls).toEqual(["stop 2", "start 2"]);
        })
    ));

test("a replaced database brings its own monitors", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* add(2, { active: 0 });
            yield* lifecycle.start(user, 1);
            calls = [];
            yield* lifecycle.unload;
            expect(yield* lifecycle.loaded).toEqual([]);
            yield* setActive(1, 0);
            yield* setActive(2, 1);
            yield* lifecycle.reload;
            expect(calls).toEqual(["stop 1", "start 2"]);
        })
    ));

test("a replaced database starts the other monitors after one that fails, and tries that one again", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            for (const id of [1, 2, 3]) {
                yield* add(id);
            }
            failingLoads.add(1);
            yield* lifecycle.reload;
            expect(calls).toEqual(["start 2", "start 3"]);
            failingLoads.clear();
            yield* pass(1);
            expect(calls).toEqual(["start 2", "start 3", "start 1"]);
        })
    ));

test("a monitor that wakes up while the database is replaced or suspended is stopped as well", async () => {
    for (const method of ["unload", "suspend"] as const) {
        await run(
            Effect.fnUntraced(function* (lifecycle) {
                yield* Effect.promise(() => store.exec("DELETE FROM monitor"));
                yield* add(1, { type: "group" });
                yield* add(2, { parent: 1 });
                yield* lifecycle.start(user, 2);
                yield* setActive(1, 0);
                yield* lifecycle.refresh([2]);
                yield* setActive(1, 1);
                const release = yield* slowStop(2);
                calls = [];
                yield* lifecycle.refresh([2]);
                const stopping = yield* fork(
                    method === "unload" ? lifecycle.unload : Effect.asVoid(lifecycle.suspend())
                );
                yield* settle;
                yield* release;
                yield* Fiber.join(stopping);
                expect(calls).toEqual(["stop 2", "stopped 2", "start 2", "stop 2"]);
            })
        );
    }
});

test.each(["start", "pause"] as const)("a %s is done even if it cannot be announced", (method) =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            calls = [];
            const announced = lifecycle[method](user, 1, Effect.fail("not announced"));
            expect(yield* Effect.flip(announced)).toBe("not announced");
            yield* pass(40);
            expect(calls).toEqual(method === "start" ? ["stop 1", "start 1"] : ["stop 1"]);
            expect(yield* stored).toEqual({ 1: method === "start" ? 1 : 0 });
        })
    )
);

test("Promise code gets the same results, and a failure as a rejection with its message", async () => {
    await Effect.runPromise(Effect.all([add(1, { type: "group" }), add(2, { parent: 1 }), add(3)]));
    const runtime = ManagedRuntime.make(makeLayer());
    const monitors = new MonitorLifecycleClient(runtime);
    const { loaded } = await runtime.runPromise(MonitorLifecycle);
    const loadedIDs = async () => (await runtime.runPromise(loaded)).map(({ id }) => id);
    await monitors.reload();
    expect(await loadedIDs()).toEqual([1, 2, 3]);

    calls = [];
    const resume = await monitors.suspend(({ id }) => id !== 1);
    await resume();
    expect(calls).toEqual(["stop 2", "stop 3", "start 2", "start 3"]);
    const resumeAgain = await monitors.suspend(({ id }) => id === 2);
    failingStarts.add(2);
    expect(await resumeAgain().catch(String)).toContain("not started");

    await monitors.unload();
    expect(await loadedIDs()).toEqual([]);
    // It waits after each monitor that it starts, and the clock of this test stands still.
    await Effect.runPromise(Effect.all([setActive(1, 0), setActive(2, 0), setActive(3, 0)]));
    await monitors.startAll();
    await monitors.beginShutdown();
    await monitors.stopAll();
    expect(isShuttingDown()).toBe(true);
    await runtime.dispose();
});

test("a wake-up that waits behind a pause does not start the paused monitor", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1, { type: "group", active: 0 });
            yield* add(2, { parent: 1 });
            yield* lifecycle.start(user, 2);
            yield* lifecycle.refresh([2]);
            const end = yield* Deferred.make<void>();
            const changing = yield* fork(lifecycle.change(user, 2, () => Deferred.await(end)));
            yield* settle;
            const pausing = yield* fork(lifecycle.pause(user, 2));
            yield* settle;
            yield* setActive(1, 1);
            yield* lifecycle.refresh([2]);
            calls = [];
            yield* Deferred.succeed(end, undefined);
            yield* Fiber.join(changing);
            yield* Fiber.join(pausing);
            yield* settle;
            expect(calls.filter((call) => call.startsWith("start"))).toEqual([]);
        })
    ));

test("a clearing that ends does not start a monitor that was paused meanwhile", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            const resume = yield* lifecycle.suspend();
            yield* lifecycle.pause(user, 1);
            calls = [];
            yield* resume;
            yield* pass(40);
            expect(calls).toEqual([]);
        })
    ));

test("a clearing that ends after the shutdown starts nothing", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* add(2);
            yield* lifecycle.start(user, 1);
            yield* failLoads;
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* allowLoads;
            yield* lifecycle.start(user, 2);
            const resume = yield* lifecycle.suspend();
            yield* lifecycle.beginShutdown;
            yield* lifecycle.stopAll;
            calls = [];
            yield* resume;
            yield* pass(40);
            expect(calls).toEqual([]);
        })
    ));

test("a clearing that ends twice starts a monitor once", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* lifecycle.start(user, 1);
            const resume = yield* lifecycle.suspend();
            calls = [];
            yield* resume;
            yield* resume;
            expect(calls).toEqual(["start 1"]);
        })
    ));

test("a clearing does not reset the pauses and the log of a monitor that waits for another try", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* execute("UPDATE monitor SET interval = 60");
            yield* failLoads;
            yield* Effect.flip(lifecycle.start(user, 1));
            yield* pass(3);
            for (let clearing = 0; clearing < 3; clearing++) {
                yield* Effect.flatten(lifecycle.suspend());
            }
            expect(failures()).toHaveLength(1);
            yield* allowLoads;
            yield* pass(29);
            expect(starts()).toBe(0);
            yield* pass(1);
            expect(starts()).toBe(1);
            expect(logged.join("\n")).toContain("Monitor 1 runs after 6 failed starts");
        })
    ));

test("a stored interval of 0 does not try again without a pause", () =>
    run(
        Effect.fnUntraced(function* (lifecycle) {
            yield* add(1);
            yield* execute("UPDATE monitor SET interval = 0");
            failingStarts.add(1);
            yield* Effect.exit(lifecycle.start(user, 1));
            calls = [];
            yield* pass(5);
            expect(starts()).toBeLessThanOrEqual(5);
            expect(starts()).toBeGreaterThan(0);
        })
    ));

/** A small generator, so that a failing sequence can be run again by its seed. */
function randomBelow(seed: number) {
    let state = seed;
    return (limit: number) => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return Math.floor((state / 2 ** 32) * limit);
    };
}

test.each(Array.from({ length: 20 }, (_, index) => index + 1))(
    "any sequence of changes leaves one loop for each active monitor and none for the others, seed %d",
    async (seed) => {
        const below = randomBelow(seed);
        const ids = [2, 3, 4];
        /** Each loop that was started and not stopped, also a second one of the same monitor. */
        const loops = new Set<LoadedMonitor>();
        const loopsOf = (): ReadonlyArray<number> => [...loops].map(({ id }) => id).sort((a, b) => a - b);
        const pauseBriefly = async () => {
            for (let step = below(4); step > 0; step--) {
                await Promise.resolve();
            }
        };
        const strictRunner = {
            async load(id: number) {
                await pauseBriefly();
                return runner.load(id);
            },
            async start(monitor: LoadedMonitor, options: StartOptions) {
                await runner.start(monitor, options);
                loops.add(monitor);
            },
            async stop(monitor: LoadedMonitor) {
                monitor.isStop = true;
                await pauseBriefly();
                loops.delete(monitor);
            },
        };
        const reading = spyOn(store, "getAll");
        const layer = MonitorLifecycle.layer.pipe(
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provide(fakeRunnerLayer(strictRunner)),
            Layer.provideMerge(layerLoggingWith(() => {})),
            Layer.provideMerge(TestClock.layer())
        );
        const sequence = Effect.fnUntraced(function* (lifecycle: MonitorLifecycle["Service"]) {
            yield* add(1, { type: "group" });
            for (const id of ids) {
                yield* add(id, { parent: 1 });
            }
            const resumes: Array<Effect.Effect<void, unknown>> = [];
            const suspend = Effect.map(lifecycle.suspend(), (resume) => resumes.push(resume));
            const endSuspension = Effect.suspend(() => resumes.shift() ?? Effect.void);
            const switchGroup = Effect.suspend(() =>
                Effect.andThen(below(2) ? lifecycle.start(user, 1) : lifecycle.pause(user, 1), lifecycle.refresh(ids))
            );
            const breakSomething = Effect.sync(() => {
                failingLoads = new Set(ids.filter(() => below(3) === 0));
                failingStarts = new Set(ids.filter(() => below(3) === 0));
            });
            const addAgain = (id: number) =>
                Effect.andThen(
                    Effect.promise(() =>
                        store.exec(
                            "INSERT OR IGNORE INTO monitor (id, name, type, parent, active, user_id) VALUES (?, 'again', 'http', 1, 1, 1)",
                            [id]
                        )
                    ),
                    lifecycle.start(user, id)
                );
            const actions = [
                (id: number) => lifecycle.start(user, id),
                (id: number) => lifecycle.pause(user, id),
                (id: number) => lifecycle.remove(user, id),
                (id: number) => lifecycle.removeFromGroup(user, 1, id),
                addAgain,
                (id: number) => lifecycle.change(user, id, (inOwnTurn) => inOwnTurn.restart),
                () => lifecycle.startAll,
                () => suspend,
                () => endSuspension,
                () => switchGroup,
                () => Effect.andThen(lifecycle.unload, lifecycle.reload),
                () => breakSomething,
                () => TestClock.adjust(below(5000)),
            ];
            const fibers = [];
            const isShutdown = seed % 3 === 0;
            for (let step = 0; step < 60; step++) {
                const action = actions[below(actions.length)];
                const effect: Effect.Effect<unknown, unknown> = action(ids[below(ids.length)]);
                fibers.push(yield* fork(Effect.exit(effect)));
                if (below(3) === 0) {
                    yield* Effect.promise(() => Bun.sleep(1));
                }
                if (isShutdown && step === 40) {
                    yield* lifecycle.beginShutdown;
                    fibers.push(yield* fork(Effect.exit(lifecycle.stopAll)));
                }
            }
            yield* pass(5);
            yield* Effect.forEach(fibers, Fiber.join);
            yield* Effect.forEach(resumes, Effect.exit);
            const isActive = yield* stored;
            const active = [1, ...ids].filter((id) => isActive[id] === 1);

            failingLoads.clear();
            failingStarts.clear();
            const running = loopsOf();
            const planned = isShutdown ? [] : active.filter((id) => !running.includes(id));
            expect([...running, ...planned].sort((a, b) => a - b)).toEqual(isShutdown ? [] : active);
            reading.mockClear();
            yield* pass(31);
            const asked = reading.mock.calls
                .filter(([sql]) => sql.includes("AND active = 1"))
                .map(([, params]) => Number(params?.[0]));
            expect(asked.sort((a, b) => a - b)).toEqual([...planned]);
            expect(loopsOf()).toEqual(isShutdown ? [] : active);
        });
        await Effect.runPromise(MonitorLifecycle.use(sequence).pipe(Effect.provide(layer)));
    }
);
