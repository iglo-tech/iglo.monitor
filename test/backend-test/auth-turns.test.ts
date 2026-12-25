import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { AuthLimits } from "@/server/services/auth-limits";

const limits = Layer.provideMerge(AuthLimits.layer, DatabaseMaintenance.layer);

const busy = Exit.fail(expect.objectContaining({ message: "The server is busy. Try again in a moment." }));
const run = <A, E>(effect: Effect.Effect<A, E, AuthLimits>) =>
    DatabaseMaintenance.use((gate) => gate.run(effect)).pipe(
        Effect.provide(Layer.merge(limits, TestClock.layer())),
        Effect.runPromise
    );
const seconds = (count: number) => Effect.sleep(`${count} seconds`);

test("a login waits 10 seconds for its turn, and then hears that the server is busy", async () => {
    await run(
        Effect.gen(function* () {
            const { inLoginTurn } = yield* AuthLimits;
            const started: Array<string> = [];
            const login = (name: string, duration: number) =>
                Effect.forkChild(
                    inLoginTurn(
                        Effect.andThen(
                            Effect.sync(() => started.push(name)),
                            Effect.as(seconds(duration), name)
                        )
                    )
                );
            const long = yield* login("long", 30);
            const short = yield* login("short", 9);
            const waiting = yield* login("waiting", 5);
            const refused = yield* login("refused", 1);
            yield* TestClock.adjust("9 seconds");
            expect(started).toEqual(["long", "short", "waiting"]);
            yield* TestClock.adjust("1 second");
            expect(yield* Fiber.await(refused)).toEqual(busy);
            // Only the wait is limited, not the check.
            yield* TestClock.adjust("20 seconds");
            expect(yield* Effect.all([long, short, waiting].map(Fiber.join))).toEqual(["long", "short", "waiting"]);

            const next = yield* login("next", 0);
            yield* TestClock.adjust("0 seconds");
            expect(yield* Fiber.join(next)).toBe("next");
            expect(started).toEqual(["long", "short", "waiting", "next"]);
        })
    );
});

test("a check that fails gives its place back", async () => {
    await run(
        Effect.gen(function* () {
            const { inLoginTurn, inAccountTurn } = yield* AuthLimits;
            for (const inTurn of [inLoginTurn, inAccountTurn]) {
                for (const failure of [Effect.fail("no"), Effect.die("broken"), Effect.interrupt]) {
                    for (const _ of [1, 2, 3]) {
                        expect(Exit.isFailure(yield* Effect.exit(inTurn(failure)))).toBe(true);
                    }
                }
                expect(yield* inTurn(Effect.succeed("free"))).toBe("free");
            }
        })
    );
});

test("a logged-in client does not wait for a login, only for another logged-in client", async () => {
    await run(
        Effect.gen(function* () {
            const { inLoginTurn, inAccountTurn } = yield* AuthLimits;
            for (const _ of [1, 2, 3]) {
                yield* Effect.forkChild(inLoginTurn(seconds(60)));
            }
            yield* TestClock.adjust("1 second");
            expect(yield* inAccountTurn(Effect.succeed("done"))).toBe("done");
            yield* Effect.forkChild(inAccountTurn(seconds(60)));
            const second = yield* Effect.forkChild(inAccountTurn(Effect.succeed("done")));
            yield* TestClock.adjust("10 seconds");
            expect(yield* Fiber.await(second)).toEqual(busy);
            yield* TestClock.adjust("3 minutes");
        })
    );
});

test("at most 20 logins wait, and the next one hears at once that the server is busy", async () => {
    await run(
        Effect.gen(function* () {
            const { inLoginTurn, inAccountTurn } = yield* AuthLimits;
            const logins = yield* Effect.forEach(Array.from({ length: 22 }), () =>
                Effect.forkChild(inLoginTurn(seconds(1)))
            );
            yield* TestClock.adjust("0 seconds");
            expect(yield* Effect.exit(inLoginTurn(Effect.void))).toEqual(busy);
            expect(yield* inAccountTurn(Effect.succeed("done"))).toBe("done");

            // Two are done, so two more may wait.
            yield* TestClock.adjust("1 second");
            const later = yield* Effect.forEach([1, 2], () => Effect.forkChild(inLoginTurn(Effect.succeed("later"))));
            yield* TestClock.adjust("0 seconds");
            expect(yield* Effect.exit(inLoginTurn(Effect.void))).toEqual(busy);
            // A client that leaves makes room.
            yield* Fiber.interrupt(logins[21]!);
            const last = yield* Effect.forkChild(inLoginTurn(Effect.succeed("last")));
            yield* TestClock.adjust("9 seconds");
            yield* Effect.forEach(logins.slice(0, 20), Fiber.join);
            yield* TestClock.adjust("1 second");
            expect(yield* Effect.forEach([...later, last], Fiber.join)).toEqual(["later", "later", "last"]);
        })
    );
});

test("a stop ends the wait of all checks at once, and only those that run go on", async () => {
    await run(
        Effect.gen(function* () {
            const { inLoginTurn, inAccountTurn, endAtStop } = yield* AuthLimits;
            const check = Effect.as(seconds(5), "done");
            const running = yield* Effect.forEach([inLoginTurn, inLoginTurn, inAccountTurn], (inTurn) =>
                Effect.forkChild(inTurn(check))
            );
            yield* TestClock.adjust("0 seconds");
            const waiting = yield* Effect.forEach([inLoginTurn, inLoginTurn, inAccountTurn], (inTurn) =>
                Effect.forkChild(inTurn(check))
            );
            yield* TestClock.adjust("0 seconds");
            yield* endAtStop;
            // The clock stands still, so nothing but the stop can end the wait.
            expect(yield* Effect.forEach(waiting, Fiber.await)).toEqual([busy, busy, busy]);
            yield* TestClock.adjust("5 seconds");
            expect(yield* Effect.forEach(running, Fiber.join)).toEqual(["done", "done", "done"]);
            expect(yield* Effect.exit(inLoginTurn(check))).toEqual(busy);
        })
    );
});
