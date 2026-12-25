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
