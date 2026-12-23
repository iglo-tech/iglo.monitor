import { expect, test } from "bun:test";
import { readableError } from "@/server/readable-error";

test("an error with a message stays the same", () => {
    const error = new AggregateError([new Error("inner")], "outer");
    expect(readableError(error)).toBe(error);
});

test("an error without a message gets each reason once", () => {
    const reasons = [new Error("first"), "second", new Error("first")];
    expect(readableError(new AggregateError(reasons)).message).toBe("first; second");
});

test("anything that has no text is an unknown error", () => {
    const loop = new AggregateError([]);
    loop.errors.push(loop);
    for (const value of [loop, new AggregateError([Object.create(null)]), Object.create(null), undefined]) {
        expect(readableError(value).message).toBe("Unknown error");
    }
});
