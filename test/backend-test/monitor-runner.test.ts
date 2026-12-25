import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import { runnerLayer } from "@/../test/monitor-checks";
import { monitorOf, storedMonitor } from "@/../test/monitors";
import { MonitorRepository } from "@/server/repositories/monitors";
import { MAX_INTERVAL_SECOND } from "@/constants";
import type { CheckRun } from "@/server/monitor-check";
import { layerLoggingWith } from "@/server/services/logging";
import { LoadedMonitor, MonitorRunner } from "@/server/services/monitor-runner";

const interval = 60;
const options = { firstDelay: 0, isShuttingDown: () => false };

/** The run and the signal of each check, in order. */
let checks: Array<{ run: CheckRun; signal: AbortSignal }>;
let check: () => Promise<number | null>;
let areGroupsActive: () => Promise<boolean>;
let recorded: Array<unknown>;
let record: (error: unknown) => void;
let logged: Array<string>;
let directory: string;

beforeEach(() => {
    checks = [];
    check = async () => interval * 1000;
    areGroupsActive = async () => true;
    recorded = [];
    record = (error) => recorded.push(error);
    logged = [];
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-runner-"));
});

afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

const model = (type = "http") => monitorOf({ interval, type });

/** After a start, the loop lets waiting work go first. This waits until it has come to its first check. */
const settled = (runner: MonitorRunner["Service"]): MonitorRunner["Service"] => ({
    ...runner,
    start: (monitor, start) => Effect.andThen(runner.start(monitor, start), Effect.yieldNow),
});

const run = <A, E>(use: (runner: MonitorRunner["Service"]) => Effect.Effect<A, E>, prepare = settled) =>
    Effect.runPromise(
        MonitorRunner.use((runner) => use(prepare(runner))).pipe(
            Effect.provide(
                runnerLayer(
                    {
                        areGroupsActive: () => areGroupsActive(),
                        check: (_model, state, signal) => {
                            checks.push({ run: state, signal });
                            return check();
                        },
                    },
                    (error) => record(error)
                ).pipe(
                    Layer.provide(
                        Layer.mock(MonitorRepository, {
                            load: (id) =>
                                Effect.succeed(
                                    id === 1 ? Option.some({ ...storedMonitor, user_id: 7, interval }) : Option.none()
                                ),
                        })
                    ),
                    Layer.provideMerge(layerLoggingWith((...parts) => logged.push(parts.join(" ")))),
                    Layer.provideMerge(TestClock.layer())
                )
            )
        )
    );

/** Lets everything run that does not wait for the clock or for a held check. */
const settle = Effect.promise(() => Bun.sleep(5));
const advance = (milliseconds: number) =>
    Effect.andThen(settle, Effect.andThen(TestClock.adjust(milliseconds), settle));

test("the first check runs at once, and each next one after the delay that the check returned", async () => {
    const delays = [5000, 7000];
    check = async () => delays.shift() ?? null;
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), options);
            expect(checks).toHaveLength(1);
            yield* advance(4999);
            expect(checks).toHaveLength(1);
            yield* advance(1);
            expect(checks).toHaveLength(2);
            yield* advance(6999);
            expect(checks).toHaveLength(2);
            yield* advance(1);
            expect(checks).toHaveLength(3);
            // Null ends the loop.
            yield* advance(24 * 60 * 60 * 1000);
            expect(checks).toHaveLength(3);
        })
    );
    expect(new Set(checks.map(({ run: state }) => state)).size).toBe(1);
});

test("the first check waits for its delay", () =>
    run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), { ...options, firstDelay: 700 });
            yield* advance(699);
            expect(checks).toHaveLength(0);
            yield* advance(1);
            expect(checks).toHaveLength(1);
        })
    ));

test.each([Number.NaN, -5, 0.5, MAX_INTERVAL_SECOND * 1000 + 1, Number.POSITIVE_INFINITY])(
    "a delay of %p ms becomes one second",
    (delay) => {
        check = async () => delay;
        return run((runner) =>
            Effect.gen(function* () {
                yield* runner.start(new LoadedMonitor(model()), options);
                yield* advance(999);
                expect(checks).toHaveLength(1);
                yield* advance(1);
                expect(checks).toHaveLength(2);
            })
        );
    }
);

test.each([
    [true, false],
    [false, true],
])("a push monitor waits its interval first (groups active: %p)", async (isActive, isAsleep) => {
    areGroupsActive = async () => isActive;
    const monitor = new LoadedMonitor(model("push"));
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            yield* settle;
            expect(monitor.isAsleep).toBe(isAsleep);
            yield* advance(interval * 1000 - 1);
            expect(checks).toHaveLength(0);
            yield* advance(1);
            expect(checks).toHaveLength(1);
        })
    );
});

test("a push monitor whose groups cannot be read reports that and still waits its interval", async () => {
    const failure = new Error("disk I/O error");
    areGroupsActive = () => Promise.reject(failure);
    const monitor = new LoadedMonitor(model("push"));
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(1);
        })
    );
    expect(monitor.isAsleep).toBe(false);
    expect(recorded).toEqual([failure]);
});

test("a push monitor stopped while its groups are read is not marked as asleep", async () => {
    const groups = Promise.withResolvers<boolean>();
    areGroupsActive = () => groups.promise;
    const monitor = new LoadedMonitor(model("push"));
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            const stopping = yield* Effect.forkChild(runner.stop(monitor), { startImmediately: true });
            groups.resolve(false);
            yield* Fiber.join(stopping);
        })
    );
    expect(monitor.isAsleep).toBe(false);
});

test("a stop ends the wait for the next check", async () => {
    const monitor = new LoadedMonitor(model());
    await run((runner) =>
        Effect.gen(function* () {
            expect(monitor.isStop).toBeUndefined();
            yield* runner.start(monitor, options);
            expect(monitor.isStop).toBe(false);
            yield* settle;
            yield* runner.stop(monitor);
            expect(monitor.isStop).toBe(true);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(1);
        })
    );
});

test("a stop tells a running check, and waits for its end", async () => {
    const held = Promise.withResolvers<number>();
    check = () => held.promise;
    const monitor = new LoadedMonitor(model());
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            const [{ run: state, signal }] = checks;
            expect([state.isStopped(), signal.aborted]).toEqual([false, false]);
            let hasStopped = false;
            const stopping = yield* Effect.forkChild(
                Effect.andThen(
                    runner.stop(monitor),
                    Effect.sync(() => {
                        hasStopped = true;
                    })
                ),
                { startImmediately: true }
            );
            yield* settle;
            expect([state.isStopped(), signal.aborted, hasStopped]).toEqual([true, true, false]);
            held.resolve(1000);
            yield* Fiber.join(stopping);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(1);
        })
    );
});

test("a second start replaces the first one, with a state of its own", async () => {
    const monitor = new LoadedMonitor(model());
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            checks[0].run.retries = 3;
            yield* runner.start(monitor, options);
            expect(checks.map(({ run: { retries } }) => retries)).toEqual([3, 0]);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(3);
            yield* runner.stop(monitor);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(3);
        })
    );
});

test("a stop that was already waiting when the monitor started comes before the first check", async () => {
    const monitor = new LoadedMonitor(model());
    const startAndStop = (runner: MonitorRunner["Service"]) =>
        Effect.andThen(runner.start(monitor, options), runner.stop(monitor));
    await run(startAndStop, (runner) => runner);
    expect(checks).toEqual([]);
});

test("no check starts during the shutdown", async () => {
    let isShuttingDown = false;
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), { ...options, isShuttingDown: () => isShuttingDown });
            isShuttingDown = true;
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(1);
        })
    );
});

test("a failed check is reported, and the next one runs after the interval", async () => {
    const failure = new Error("disk I/O error");
    check = () => Promise.reject(failure);
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), options);
            yield* advance(interval * 1000 - 1);
            expect(checks).toHaveLength(1);
            check = async () => null;
            yield* advance(1);
            expect(checks).toHaveLength(2);
        })
    );
    expect(recorded).toEqual([failure]);
    expect(logged).toEqual([
        expect.stringContaining("Please report to https://github.com/iglo-tech/iglo.monitor/issues"),
        expect.stringContaining("Try to restart the monitor"),
    ]);
});

test("a locked database takes one line a minute without a stack, and one when the checks work again", async () => {
    const { promise: lockedError, resolve } = Promise.withResolvers<unknown>();
    const file = path.join(directory, "locked.db");
    using holder = new Database(file);
    using other = new Database(file);
    holder.run("BEGIN IMMEDIATE");
    try {
        other.run("BEGIN IMMEDIATE");
    } catch (error) {
        resolve(new Error("Another program is using the database. Try again.", { cause: error }));
    }
    const failure = await lockedError;
    check = async () => {
        if (checks.length <= 10) {
            throw failure;
        }
        return 10_000;
    };
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor({ ...model(), interval: 10 }), options);
            for (let checked = 1; checked <= 12; checked++) {
                expect(checks).toHaveLength(checked);
                yield* advance(10_000);
            }
        })
    );
    expect(recorded).toEqual([]);
    const line = "The check of monitor 1 failed. Another program is using the database. It is tried again.";
    expect(logged).toEqual([
        `monitor error ${line}`,
        `monitor error ${line}`,
        "monitor info Monitor 1 is checked again after 10 failed checks",
    ]);
});

test.each([
    ["with an error whose message is a number", Object.assign(new Error(), { message: 5 })],
    ["with an object without a prototype", Object.create(null)],
])("a check that rejects %s is logged, and the loop goes on", async (_name, value: unknown) => {
    check = () => (checks.length === 1 ? Promise.reject(value) : Promise.resolve(null));
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), options);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(2);
        })
    );
    expect(logged).toEqual([expect.stringContaining("The check loop failed and goes on")]);
});

test("a mistake while an error is reported is logged, and the loop goes on", async () => {
    record = () => {
        throw new Error("a mistake in the report");
    };
    check = () => (checks.length === 1 ? Promise.reject(new Error("failed")) : Promise.resolve(null));
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), options);
            yield* advance(interval * 1000 - 1);
            expect(checks).toHaveLength(1);
            yield* advance(1);
            expect(checks).toHaveLength(2);
        })
    );
    expect(logged).toEqual([expect.stringMatching(/The check loop failed and goes on.*a mistake in the report/s)]);
});

test("an error in the question whether the server stops is logged, and the loop goes on", async () => {
    let questions = 0;
    const isShuttingDown = () => {
        questions++;
        if (questions === 1) {
            throw new Error("a mistake in the question");
        }
        return false;
    };
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(new LoadedMonitor(model()), { ...options, isShuttingDown });
            yield* settle;
            expect(checks).toHaveLength(1);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(2);
        })
    );
    expect(logged).toEqual([expect.stringMatching(/The check loop failed and goes on.*a mistake in the question/s)]);
});

test("a check that fails because its monitor stopped is not reported", async () => {
    const held = Promise.withResolvers<number>();
    check = () => held.promise;
    const monitor = new LoadedMonitor(model());
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            const stopping = yield* Effect.forkChild(runner.stop(monitor), { startImmediately: true });
            held.reject(new Error("aborted"));
            yield* Fiber.join(stopping);
        })
    );
    expect([...recorded, ...logged]).toEqual([]);
});

test("a check marks its monitor as asleep, and wakes it up once", async () => {
    const monitor = new LoadedMonitor(model());
    await run((runner) =>
        Effect.gen(function* () {
            yield* runner.start(monitor, options);
            const [{ run: state }] = checks;
            state.fallAsleep();
            expect(monitor.isAsleep).toBe(true);
            expect([state.wakeUp(), monitor.isAsleep, state.wakeUp()]).toEqual([true, false, false]);
            state.fallAsleep();
            yield* runner.stop(monitor);
            expect(monitor.isAsleep).toBe(false);
        })
    );
});

test("the end of the application waits for a running check", async () => {
    const held = Promise.withResolvers<number>();
    check = () => held.promise;
    let hasEnded = false;
    const ending = run((runner) => runner.start(new LoadedMonitor(model()), options)).then(() => {
        hasEnded = true;
    });
    await Bun.sleep(20);
    expect([checks.length, hasEnded]).toEqual([1, false]);
    held.resolve(1000);
    await ending;
});

test("a loaded monitor takes its ID, account and settings from the database", () =>
    run((runner) =>
        Effect.gen(function* () {
            const monitor = yield* runner.load(1);
            expect(monitor).toMatchObject({ id: 1, user_id: 7, settings: { interval }, isAsleep: false });
            expect(monitor.isStop).toBeUndefined();
        })
    ));

test("a monitor that was deleted meanwhile cannot be loaded", () =>
    run((runner) =>
        Effect.gen(function* () {
            const error = yield* Effect.flip(runner.load(2));
            expect(error).toMatchObject({ _tag: "MonitorMissing", message: "Monitor 2 does not exist." });
        })
    ));

test("a monitor that was loaded again replaces its own loop, and stops with either object", () =>
    run((runner) =>
        Effect.gen(function* () {
            const [first, second] = [new LoadedMonitor(model()), new LoadedMonitor(model())];
            yield* runner.start(first, options);
            yield* runner.start(second, options);
            expect([first.isStop, second.isStop, checks.length]).toEqual([true, false, 2]);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(3);
            yield* runner.stop(first);
            expect(second.isStop).toBe(true);
            yield* advance(interval * 1000);
            expect(checks).toHaveLength(3);
        })
    ));
