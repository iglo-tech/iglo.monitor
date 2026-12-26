import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { failed, withConnection } from "@/server/monitor-types/connection";

/** Closes a connection of a driver after an answer. */
const closing = (close: Effect.Effect<unknown, ReturnType<typeof failed>>) => {
    let cuts = 0;
    const answer = withConnection(
        { name: "Test", open: Effect.succeed("connection"), close: () => close, cut: () => void cuts++ },
        100,
        () => Effect.succeed("answer")
    );
    return Effect.runPromise(Effect.scoped(answer)).then((result) => ({ result, cuts }));
};

test("a connection that never closes is cut at the limit, and the answer stays", async () => {
    const start = performance.now();
    expect(await closing(Effect.never)).toEqual({ result: "answer", cuts: 1 });
    expect(performance.now() - start).toBeGreaterThan(1000);
});

test("an error while closing does not change the answer", async () => {
    expect(await closing(Effect.fail(failed(new Error("goodbye"))))).toEqual({ result: "answer", cuts: 1 });
});
