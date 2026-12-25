import { beforeEach, describe, expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { MaxOpsBeforeYield } from "effect/Scheduler";
import { DatabaseMaintenance, DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { makeMaintenanceGate } from "../maintenance-gate";

const TIME_LIMIT = 5000;

const settle = () => Bun.sleep(5);

describe("the gate for Promise code", () => {
    let gate: DatabaseMaintenanceCoordinator;
    let steps: Array<string>;

    /** An operation that ends when the test says so. */
    const held = (name: string) => {
        const { promise, resolve, reject } = Promise.withResolvers<string>();
        const operation = async () => {
            steps.push(`${name} starts`);
            const result = await promise;
            steps.push(`${name} ends`);
            return result;
        };
        return { operation, end: () => resolve(name), fail: reject };
    };

    beforeEach(() => {
        gate = makeMaintenanceGate();
        steps = [];
    });

    test(
        "ordinary work runs at the same time, and maintenance alone after it",
        async () => {
            const [first, second, cleanup, late] = [held("first"), held("second"), held("cleanup"), held("late")];
            const results = [gate.run(first.operation), gate.run(second.operation)];
            await settle();
            results.push(gate.maintain(cleanup.operation), gate.run(late.operation));
            await settle();
            expect(steps).toEqual(["first starts", "second starts"]);
            first.end();
            await settle();
            expect(steps).toEqual(["first starts", "second starts", "first ends"]);
            second.end();
            await settle();
            expect(steps.slice(3)).toEqual(["second ends", "cleanup starts"]);
            cleanup.end();
            await settle();
            expect(steps.slice(5)).toEqual(["cleanup ends", "late starts"]);
            late.end();
            expect(await Promise.all(results)).toEqual(["first", "second", "cleanup", "late"]);
        },
        TIME_LIMIT
    );

    test(
        "queued maintenance runs in order before the work that waits, even if one fails",
        async () => {
            const [one, two, late] = [held("one"), held("two"), held("late")];
            const failure = new Error("cleanup failed");
            const first = gate.maintain(one.operation).catch((error: unknown) => error);
            const work = gate.run(late.operation);
            const second = gate.maintain(two.operation);
            one.fail(failure);
            expect(await first).toBe(failure);
            await settle();
            expect(steps).toEqual(["one starts", "two starts"]);
            two.end();
            await second;
            late.end();
            await work;
            expect(steps).toEqual(["one starts", "two starts", "two ends", "late starts", "late ends"]);
        },
        TIME_LIMIT
    );

    test(
        "maintenance waits for work that fails, and the caller gets that error unchanged",
        async () => {
            const work = held("work");
            const failure = { ok: false };
            const failed = gate.run(work.operation).catch((error: unknown) => error);
            await settle();
            const cleanup = gate.maintain(() => steps.push("cleanup"));
            work.fail(failure);
            expect(await failed).toBe(failure);
            await cleanup;
            expect(steps).toEqual(["work starts", "cleanup"]);
        },
        TIME_LIMIT
    );

    test(
        "work that is let in stops again if the work before it starts new maintenance",
        async () => {
            const [first, second] = [held("first cleanup"), held("second cleanup")];
            const results = [gate.maintain(first.operation)];
            const starter = gate.run(() => {
                steps.push("starter");
                results.push(gate.maintain(second.operation));
            });
            results.push(gate.run(() => steps.push("next").toString()));
            first.end();
            await starter;
            await settle();
            expect(steps).toEqual(["first cleanup starts", "first cleanup ends", "starter", "second cleanup starts"]);
            second.end();
            await Promise.all(results);
            expect(steps.slice(4)).toEqual(["second cleanup ends", "next"]);
        },
        TIME_LIMIT
    );

    test.each(["run", "maintain"] as const)("an operation of %s that throws at once rejects", async (method) => {
        const failure = new Error("thrown");
        const thrown = gate[method](() => {
            throw failure;
        });
        expect(await thrown.catch((error: unknown) => error)).toBe(failure);
        expect(await gate.run(() => "goes on")).toBe("goes on");
    });

    test("maintenance closes the gate before it returns", async () => {
        const cleanup = gate.maintain(() => steps.push("cleanup"));
        const work = gate.run(() => steps.push("work"));
        await Promise.all([cleanup, work]);
        expect(steps).toEqual(["cleanup", "work"]);
    });

    test(
        "work that has started keeps its result when the signal aborts",
        async () => {
            const work = held("work");
            const controller = new AbortController();
            const result = gate.runUnlessAborted(controller.signal, work.operation);
            await settle();
            controller.abort();
            const cleanup = gate.maintain(() => steps.push("cleanup"));
            await settle();
            expect(steps).toEqual(["work starts"]);
            work.end();
            expect(await result).toBe("work");
            await cleanup;
            expect(steps).toEqual(["work starts", "work ends", "cleanup"]);
        },
        TIME_LIMIT
    );
});

const withGate = <A>(
    body: (
        gate: DatabaseMaintenance["Service"],
        step: (name: string) => Effect.Effect<number>,
        steps: Array<string>
    ) => Effect.Effect<A>
): Promise<Array<string>> => {
    const steps: Array<string> = [];
    const step = (name: string) => Effect.sync(() => steps.push(name));
    return Effect.runPromise(
        DatabaseMaintenance.use((gate) => body(gate, step, steps)).pipe(
            Effect.as(steps),
            Effect.provide(DatabaseMaintenance.layer)
        )
    );
};

describe("the gate for Effect code", () => {
    const start = Effect.forkChild({ startImmediately: true });

    test(
        "work that waits can be interrupted, and maintenance that is interrupted opens the gate",
        async () => {
            const steps = await withGate((gate, step, log) =>
                Effect.gen(function* () {
                    const working = yield* Deferred.make<void>();
                    const first = yield* start(gate.run(Effect.ensuring(Deferred.await(working), step("first ends"))));
                    const waiting = yield* start(gate.maintain(step("cleanup")));
                    const running = yield* start(gate.run(step("interrupted work")));
                    const later = yield* start(gate.run(step("later work")));
                    yield* Fiber.interrupt(running);
                    expect(log).toEqual([]);
                    yield* Fiber.interrupt(waiting);
                    yield* Fiber.join(later);
                    yield* Deferred.succeed(working, undefined);
                    yield* Fiber.join(first);
                })
            );
            expect(steps).toEqual(["later work", "first ends"]);
        },
        TIME_LIMIT
    );

    test(
        "maintenance waits for the cleanup of interrupted work",
        async () => {
            const steps = await withGate((gate, step) =>
                Effect.gen(function* () {
                    const work = yield* start(
                        gate.run(
                            Effect.onInterrupt(Effect.never, () => Effect.andThen(Effect.sleep(5), step("undone")))
                        )
                    );
                    const maintenance = yield* start(gate.maintain(step("cleanup")));
                    yield* Fiber.interrupt(work);
                    yield* Fiber.join(maintenance);
                })
            );
            expect(steps).toEqual(["undone", "cleanup"]);
        },
        TIME_LIMIT
    );

    test(
        "maintenance runs while work waits outside, and the work goes on only after it",
        async () => {
            const steps = await withGate((gate, step) =>
                Effect.gen(function* () {
                    const answer = yield* Deferred.make<void>();
                    const cleaned = yield* Deferred.make<void>();
                    const wait = Effect.andThen(Deferred.await(answer), step("answer"));
                    const work = yield* start(gate.run(Effect.andThen(gate.outside(wait), step("work goes on"))));
                    const maintenance = yield* start(
                        gate.maintain(Effect.andThen(step("cleanup"), Deferred.await(cleaned)))
                    );
                    yield* Deferred.succeed(answer, undefined);
                    yield* Effect.sleep(5);
                    yield* step("cleaned");
                    yield* Deferred.succeed(cleaned, undefined);
                    yield* Fiber.joinAll([work, maintenance]);
                    // Its count is right again: maintenance still waits for work that runs.
                    const ended = yield* Deferred.make<void>();
                    const next = yield* start(gate.run(Effect.ensuring(Deferred.await(ended), step("next work"))));
                    const last = yield* start(gate.maintain(step("last cleanup")));
                    yield* Deferred.succeed(ended, undefined);
                    yield* Fiber.joinAll([next, last]);
                })
            );
            expect(steps).toEqual(["cleanup", "answer", "cleaned", "work goes on", "next work", "last cleanup"]);
        },
        TIME_LIMIT
    );

    test(
        "work that is interrupted or fails outside leaves the gate usable",
        async () => {
            const steps = await withGate((gate, step) =>
                Effect.gen(function* () {
                    const cleaned = yield* Deferred.make<void>();
                    const waiting = yield* start(gate.run(gate.outside(Effect.never)));
                    const returning = yield* start(gate.run(gate.outside(Effect.sleep(1))));
                    const maintenance = yield* start(gate.maintain(Deferred.await(cleaned)));
                    yield* Effect.sleep(5);
                    yield* Fiber.interruptAll([waiting, returning]);
                    yield* Deferred.succeed(cleaned, undefined);
                    yield* Fiber.join(maintenance);
                    yield* Effect.exit(gate.run(gate.outside(Effect.fail("no"))));
                    yield* gate.maintain(step("cleanup"));
                    yield* gate.run(step("work"));
                })
            );
            expect(steps).toEqual(["cleanup", "work"]);
        },
        TIME_LIMIT
    );
});

const after = (turns: number) => Effect.repeat(Effect.yieldNow, { times: turns });

/** An operation that ends when the test says so, and the disposal of its runtime. */
const startDisposable = () => {
    const runtime = ManagedRuntime.make(DatabaseMaintenance.layer);
    const work = Promise.withResolvers<void>();
    const steps: Array<string> = [];
    const operation = async () => {
        steps.push("starts");
        await work.promise;
        steps.push("ends");
    };
    const dispose = () => runtime.dispose().then(() => steps.push("disposed"));
    return { gate: new DatabaseMaintenanceCoordinator(runtime), steps, operation, dispose, end: work.resolve };
};

describe("while the runtime is being disposed", () => {
    test(
        "finishing waits for running work and queued maintenance, and lets nothing else in",
        async () => {
            const { gate, steps, operation, dispose, end } = startDisposable();
            const started = [gate.run(operation), gate.maintain(() => steps.push("queued maintenance"))];
            await settle();
            const finished = gate.finish().then(() => steps.push("finished"));
            const late = Promise.allSettled([
                gate.run(() => steps.push("late work")),
                gate.maintain(() => steps.push("late maintenance")),
            ]);
            await settle();
            expect(steps).toEqual(["starts"]);

            end();
            await finished;
            await Promise.all(started);
            await dispose();
            expect((await late).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
            expect(steps).toEqual(["starts", "ends", "queued maintenance", "finished", "disposed"]);
        },
        TIME_LIMIT
    );

    test.each(["run", "maintain"] as const)(
        "disposal waits for an operation that %p has started",
        async (method) => {
            const { gate, steps, operation, dispose, end } = startDisposable();
            const result = Promise.allSettled([gate[method](operation)]);
            await settle();

            const disposal = dispose();
            await settle();
            expect(steps).toEqual(["starts"]);

            end();
            await disposal;
            await result;
            expect(steps).toEqual(["starts", "ends", "disposed"]);
        },
        TIME_LIMIT
    );

    test(
        "ordinary work does not start beside maintenance that is still running",
        async () => {
            const { gate, steps, operation, dispose, end } = startDisposable();
            const maintenance = Promise.allSettled([gate.maintain(operation)]);
            await settle();
            const waiting = Promise.allSettled([gate.run(() => steps.push("waiting work"))]);

            const disposal = dispose();
            await settle();
            const late = Promise.allSettled([gate.run(() => steps.push("late work"))]);
            await settle();
            expect(steps).toEqual(["starts"]);

            end();
            await disposal;
            await maintenance;
            expect((await waiting)[0].status).toBe("rejected");
            expect((await late)[0].status).toBe("rejected");
            expect(steps).toEqual(["starts", "ends", "disposed"]);
        },
        TIME_LIMIT
    );
});

describe("when the scheduler lets others run after every step", () => {
    const start = Effect.forkChild({ startImmediately: true });
    // Every step at which the other caller can come in.
    const offsets = Array.from({ length: 25 }, (_, index) => index);
    const stepped = Effect.provideService(MaxOpsBeforeYield, 1);

    test.each([
        ["ordinary work", true, false],
        ["maintenance", false, true],
        ["both", true, true],
    ])(
        "of %s, the two never overlap",
        async (_name, isWorkStepped, isMaintenanceStepped) => {
            const overlaps = await Effect.runPromise(
                Effect.gen(function* () {
                    const gate = yield* DatabaseMaintenance;
                    const active = new Set<string>();
                    const found: Array<string> = [];
                    const visit = (name: string, others: Array<string>) =>
                        Effect.gen(function* () {
                            found.push(...others.flatMap((other) => (active.has(other) ? [`${name}, ${other}`] : [])));
                            active.add(name);
                            // Long enough for the other side to take its remaining steps.
                            yield* after(30);
                            active.delete(name);
                        });
                    const work = (name: string) => {
                        const run = gate.run(visit(name, ["cleanup", "second cleanup"]));
                        return isWorkStepped ? stepped(run) : run;
                    };
                    const maintain = (name: string, other: string) => {
                        const run = gate.maintain(visit(name, ["work", "later work", other]));
                        return isMaintenanceStepped ? stepped(run) : run;
                    };
                    for (const offset of offsets) {
                        const fibers = [
                            yield* start(work("work")),
                            yield* start(Effect.andThen(after(offset), maintain("cleanup", "second cleanup"))),
                            yield* start(Effect.andThen(after(offset * 2), maintain("second cleanup", "cleanup"))),
                            yield* start(Effect.andThen(after(20), work("later work"))),
                        ];
                        yield* Effect.forEach(fibers, Fiber.join);
                    }
                    return found;
                }).pipe(Effect.provide(DatabaseMaintenance.layer))
            );
            expect(overlaps).toEqual([]);
        },
        60_000
    );

    test("an operation does not start once its signal has aborted", async () => {
        const runtime = ManagedRuntime.make(
            Layer.merge(DatabaseMaintenance.layer, Layer.succeed(MaxOpsBeforeYield, 1))
        );
        const gate = new DatabaseMaintenanceCoordinator(runtime);
        const outcomes = new Set<string>();
        for (const offset of offsets) {
            const controller = new AbortController();
            const result = gate.runUnlessAborted(controller.signal, () =>
                controller.signal.aborted ? "too late" : "in time"
            );
            for (let turn = 0; turn < offset; turn++) {
                await new Promise(setImmediate);
            }
            controller.abort();
            outcomes.add(String(await result));
        }
        await runtime.dispose();
        expect([...outcomes].sort()).toEqual(["in time", "null"]);
    }, 60_000);
});
