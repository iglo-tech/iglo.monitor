import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { SettingsSaves } from "@/server/services/settings-saves";

const saves = Layer.provideMerge(SettingsSaves.layer, DatabaseMaintenance.layer);

test("a save that hangs lets the next ones go on, and is not stored after them", async () => {
    const stored: Array<string> = [];
    const test = Effect.gen(function* () {
        const { inTurn } = yield* SettingsSaves;
        const save = (name: string, duration: number) =>
            Effect.forkChild(
                inTurn((checkTurn) =>
                    Effect.sleep(`${duration} seconds`).pipe(
                        Effect.andThen(checkTurn),
                        Effect.andThen(Effect.sync(() => stored.push(name)))
                    )
                )
            );
        const slow = yield* save("slow", 29);
        const hanging = yield* save("hanging", 45);
        const next = yield* save("next", 20);
        const last = yield* save("last", 1);
        yield* TestClock.adjust("58 seconds");
        expect(stored).toEqual(["slow"]);
        // The end of the save that hangs must not end the turn of the next one.
        yield* TestClock.adjust("16 seconds");
        expect(yield* Fiber.await(hanging)).toEqual(
            Exit.fail(expect.objectContaining({ message: "The server is busy. Try again in a moment." }))
        );
        expect(stored).toEqual(["slow"]);
        yield* TestClock.adjust("6 seconds");
        yield* Effect.all([slow, next, last].map(Fiber.join));
        expect(stored).toEqual(["slow", "next", "last"]);
    });
    await DatabaseMaintenance.use((gate) => gate.run(test)).pipe(
        Effect.provide(Layer.merge(saves, TestClock.layer())),
        Effect.runPromise
    );
});
