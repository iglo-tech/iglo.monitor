import { afterEach, expect, setSystemTime, test } from "bun:test";
import { stable } from "./provider-recording";

afterEach(() => {
    setSystemTime();
});

test("a phone number is not taken for a time", () => {
    // Exactly whole hours after the number, read as Unix seconds.
    const now = Date.UTC(2026, 11, 25, 10, 46, 40);
    setSystemTime(now);
    expect(stable("+1000000000", now)).toBe("+1000000000");
});

test("only a current time in seconds is replaced", () => {
    const now = Date.UTC(2026, 11, 25, 10, 46, 40);
    setSystemTime(now);
    expect(stable(`${now / 1000}`, now)).toBe("<seconds>");
    expect(stable(`${now / 1000 - 3600}`, now)).toBe(`${now / 1000 - 3600}`);
});
