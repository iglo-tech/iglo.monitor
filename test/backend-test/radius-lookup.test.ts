import { expect, mock, test } from "bun:test";
import * as Effect from "effect/Effect";
import { prepareCheck } from "@/server/monitor-types/check";

// A lookup of the server name that never answers.
void mock.module("node:dns/promises", () => ({ lookup: () => new Promise(() => {}) }));
const { radiusCheck } = await import("@/server/monitor-types/radius");

test("the RADIUS check ends within its time limit when the lookup of the server hangs", async () => {
    const monitor = {
        hostname: "radius.test",
        port: null,
        timeout: 1,
        radius_username: "user",
        radius_password: "password",
        radius_secret: "secret",
        radius_called_station_id: null,
        radius_calling_station_id: null,
    };
    const started = Date.now();
    const failure = await Effect.runPromise(Effect.flip(prepareCheck(radiusCheck)(monitor)));

    expect(failure.message).toBe("RADIUS authentication failed for radius.test:1812: no answer within the time limit");
    expect(Date.now() - started).toBeLessThan(4000);
});

test("a RADIUS monitor without a secret fails before anything is sent", async () => {
    const monitor = {
        hostname: "127.0.0.1",
        port: null,
        timeout: 1,
        radius_username: "user",
        radius_password: "password",
        radius_secret: null,
        radius_called_station_id: null,
        radius_calling_station_id: null,
    };
    const failure = await Effect.runPromise(Effect.flip(prepareCheck(radiusCheck)(monitor)));

    expect(failure.message).toContain("must provide RADIUS shared secret");
});
