import { makeRepositories } from "@/../test/repositories";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOWN, PENDING, UP } from "@/constants";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { prepareCheck } from "@/server/monitor-types/check";
import type { PreparedCheck } from "@/server/monitor-types/check";
import { fromLegacy } from "@/server/monitor-types/from-legacy";
import { makeGroupCheck } from "@/server/monitor-types/group";
import { manualCheck } from "@/server/monitor-types/manual";
import { SQLiteStore } from "@/server/sqlite-store";

const secret = "s3cret-Passw0rd";

const resultOf = (check: PreparedCheck, monitor: unknown) => Effect.runPromise(Effect.result(check(monitor)));

async function found(check: PreparedCheck, monitor: unknown) {
    const result = await resultOf(check, monitor);
    if (Result.isFailure(result)) {
        throw new Error(result.failure.message);
    }
    return result.success;
}

/** What the owner reads about a failed check. */
async function failure(check: PreparedCheck, monitor: unknown) {
    const result = await resultOf(check, monitor);
    if (Result.isSuccess(result)) {
        throw new Error("The check did not fail");
    }
    return describeConnectionError(result.failure.cause, secretsOfMonitor({}));
}

describe("settings of a check", () => {
    const check = prepareCheck({
        config: Schema.Struct({ port: Schema.Number, hostname: Schema.String }),
        check: () => Effect.succeed({ status: UP }),
    });

    test("that cannot be read fail it, and name the settings without what is stored", async () => {
        const message = await failure(check, { port: secret, hostname: 1 });
        expect(message).toContain("port");
        expect(message).not.toContain(secret);
    });

    test("leave out the other settings of the monitor", async () => {
        expect(await found(check, { port: 1, hostname: "a", password: secret })).toEqual({ status: UP });
    });
});

test("what a check opens is released when it ends, also when it fails", async () => {
    let released = 0;
    const open = Effect.acquireRelease(Effect.void, () => Effect.sync(() => (released += 1)));
    const settings = Schema.Struct({});
    await found(prepareCheck({ config: settings, check: () => Effect.as(open, { status: UP }) }), {});
    await resultOf(
        prepareCheck({ config: settings, check: () => Effect.andThen(open, Effect.die("broken")) }),
        {}
    ).catch(() => undefined);
    expect(released).toBe(2);
});

describe("manual", () => {
    const check = prepareCheck(manualCheck);

    test.each([
        [UP, UP, "Up"],
        [DOWN, DOWN, "Down"],
        [PENDING, PENDING, "Pending"],
        [7, 7, "Pending"],
        [null, PENDING, "Manual monitoring - No status set"],
        [undefined, PENDING, "Manual monitoring - No status set"],
        ["", PENDING, "Pending"],
        ["1", PENDING, "Pending"],
        [secret, PENDING, "Pending"],
        [new Uint8Array([1]), PENDING, "Pending"],
    ])("the stored status %p", async (manual_status, status, msg) => {
        expect(await found(check, { id: 1, manual_status })).toEqual({ status, msg });
    });
});

describe("group", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-group-"));
    const store = new SQLiteStore({ modelMapping: {} });
    let runtime: ReturnType<typeof makeRepositories>;
    let check: PreparedCheck;

    beforeAll(async () => {
        await store.connect({
            sqlitePath: path.join(directory, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        runtime = makeRepositories(store);
        check = prepareCheck(await runtime.runPromise(makeGroupCheck));
        // Odd values, as an imported database can hold them: no name, a number as a name and text as a flag.
        await store.exec(`INSERT INTO monitor (id, name, type, parent, active) VALUES
            (1, 'group', 'group', NULL, 1),
            (2, NULL, 'manual', 1, 1),
            (3, 7, 'manual', 1, 'yes'),
            (4, 'paused', 'manual', 1, 0),
            (5, 'empty', 'group', NULL, 1)`);
    });

    afterAll(async () => {
        await runtime.dispose();
        await store.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });

    async function beat(monitorID: number, status: unknown, time = "2030-01-01 00:00:00.000") {
        await store.exec("INSERT INTO heartbeat (monitor_id, status, time) VALUES (?, ?, ?)", [
            monitorID,
            status,
            time,
        ]);
    }

    test("is pending without children, and while a child has no beat", async () => {
        expect(await found(check, { id: 5 })).toEqual({ status: PENDING, msg: "Group empty" });
        expect(await found(check, { id: 1 })).toEqual({ status: PENDING, msg: "Pending child monitors: #2, 7" });
    });

    test("is as bad as its worst child, by the beat that was stored last", async () => {
        await beat(2, DOWN);
        await beat(3, PENDING);
        await beat(4, DOWN);
        expect(await failure(check, { id: 1 })).toBe("Child monitors down: #2; pending: 7");
        // Stored later with an earlier time, as after a clock that was set back.
        await beat(2, UP, "2000-01-01 00:00:00.000");
        await beat(3, "unknown");
        expect(await found(check, { id: 1 })).toEqual({ status: UP, msg: "All children up and running" });
    });
});

describe("a type that is not rewritten", () => {
    test("keeps what it wrote before it failed", async () => {
        const beatOfCheck = { status: DOWN };
        const type = {
            check: async () => {
                Object.assign(beatOfCheck, { ping: 5 });
                throw new Error("no");
            },
        };
        const result = await Effect.runPromise(Effect.result(fromLegacy(type, beatOfCheck, [])));
        expect(Result.isFailure(result) && result.failure.findings).toEqual({ status: DOWN, ping: 5 });
    });

    test("must fail for a target that is down, unless it may set any status", async () => {
        const type = { check: async () => {} };
        const run = (allowCustomStatus: boolean) =>
            Effect.runPromise(Effect.result(fromLegacy({ ...type, allowCustomStatus }, { status: DOWN }, [])));
        expect(Result.isFailure(await run(false))).toBe(true);
        expect(Result.isSuccess(await run(true))).toBe(true);
    });
});
