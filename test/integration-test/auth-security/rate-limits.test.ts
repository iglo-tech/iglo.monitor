import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Fields } from "@/../test/integration-test/contracts/harness";
import { binaryPath, connectRealtime, ctx, lowCostPasswordHash, registerCleanup, startApp, stopApp } from "./harness";

registerCleanup();

// The buckets refill in real time. The source server gets a clock that stands still, so its counts are exact.
// A compiled binary cannot load a preload, so there the refill of the measured time is allowed.
const inheritedOptions = process.env.BUN_OPTIONS;
beforeAll(() => {
    if (!binaryPath) {
        process.env.BUN_OPTIONS = `--preload=${path.join(import.meta.dirname, "preload-frozen-clock.ts")}`;
    }
});
afterAll(() => {
    if (inheritedOptions === undefined) {
        delete process.env.BUN_OPTIONS;
    } else {
        process.env.BUN_OPTIONS = inheritedOptions;
    }
});

/** Checks how many requests were blocked, when one token per `refillMs` came back since `startedAt`. */
function expectBlocked(results: Array<Fields>, expected: number, startedAt: number, refillMs: number) {
    const refilled = binaryPath ? Math.floor((performance.now() - startedAt) / refillMs) : 0;
    const blocked = results.filter((result) => result.msg === "Too frequently, try again later.").length;
    expect(blocked).toBeLessThanOrEqual(expected);
    expect(blocked).toBeGreaterThanOrEqual(expected - refilled);
}

/** Adds accounts whose password check takes no time, so that the limits are the only thing that a test measures. */
async function addLowCostUsers(usernames: Array<string>) {
    const hash = await lowCostPasswordHash("other-password");
    const database = new Database(path.join(ctx.dataDir, "kuma.db"));
    database.run("PRAGMA busy_timeout = 5000");
    const insert = database.query("INSERT INTO user (username, password) VALUES (?, ?)");
    database.transaction(() => usernames.forEach((username) => insert.run(username, hash)))();
    database.close();
}

describe("production authentication boundaries", () => {
    test("reserves a password-login token before concurrent credential verification", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-login-concurrency-"));
        const port = await startApp();
        const socket = await connectRealtime(port);
        expect((await socket.request("setup", "admin", "admin-password")).ok).toBe(true);

        const results = await Promise.all(
            Array.from({ length: 35 }, () =>
                socket.request("login", {
                    username: "admin",
                    password: "wrong-password",
                    token: "",
                })
            )
        );

        expect(results.filter((result) => result.msg === "Too frequently, try again later.")).not.toHaveLength(0);
    }, 120_000);

    test("login throttling does not let unrelated usernames exhaust the admin bucket", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-login-rate-limit-"));
        const port = await startApp();
        const socket = await connectRealtime(port);
        expect((await socket.request("setup", "admin", "admin-password")).ok).toBe(true);

        // The attempts come from two addresses, so that only the limits of the names count.
        const admin = { username: "admin", password: "admin-password", token: "" };
        expect(await socket.request("login", admin)).toMatchObject({ ok: true });
        expect(await socket.request("setSettings", { trustProxy: true }, "")).toMatchObject({ ok: true });
        const others = await Promise.all(
            ["203.0.113.1", "203.0.113.2"].map((address) => connectRealtime(port, { "x-forwarded-for": address }))
        );
        for (let index = 0; index < 21; index++) {
            await others[index % others.length].request("login", {
                username: `missing-${index}`,
                password: "wrong-password",
                token: "",
            });
        }

        expect(await socket.request("login", admin)).toMatchObject({ ok: true });
    }, 120_000);

    test("limits the real WebSocket peer despite rotated forwarding headers", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-ws-peer-source-"));
        let port = await startApp();
        const setup = await connectRealtime(port);
        expect((await setup.request("setup", "admin", "admin-password")).ok).toBe(true);
        await stopApp();
        await addLowCostUsers(Array.from({ length: 90 }, (_, identity) => `identity-${identity}`));
        port = await startApp();
        const spoofedSockets = await Promise.all(
            Array.from({ length: 5 }, (_, index) =>
                connectRealtime(port, {
                    "x-forwarded-for": `203.0.113.${index + 1}`,
                    "x-real-ip": `198.51.100.${index + 1}`,
                })
            )
        );

        // Fewer than the messages that an address may send before a login.
        // Each identity has a bucket of its own, but all of them come from one address.
        const startedAt = performance.now();
        const responses = await Promise.all(
            Array.from({ length: 90 }, (_, identity) =>
                spoofedSockets[identity % spoofedSockets.length].request("login", {
                    username: `identity-${identity}`,
                    password: "wrong-password",
                    token: "",
                })
            )
        );

        expectBlocked(responses, 70, startedAt, 1000);
        expect(
            await spoofedSockets[0].request("login", {
                username: "admin",
                password: "admin-password",
                token: "",
            })
        ).toMatchObject({ msg: "Too frequently, try again later." });
    }, 120_000);

    test("preserves WebSocket partial penalties through adversarial churn", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-rate-limit-churn-"));
        let port = await startApp();
        let socket = await connectRealtime(port);
        expect((await socket.request("setup", "admin", "admin-password")).ok).toBe(true);
        await stopApp();
        // The admin bucket refills one token every 3 s. With production-cost
        // hashes the 19 sequential wrong-password verifications below took long
        // enough on a loaded host to refill a token and break the exact count, so
        // all users get a low-cost Argon2id hash (verification cost is read from
        // the stored hash). The production parameters are covered in native-utils.
        const database = new Database(path.join(ctx.dataDir, "kuma.db"));
        database.run("PRAGMA busy_timeout = 5000");
        database
            .query("UPDATE user SET password = ? WHERE username = ?")
            .run(await lowCostPasswordHash("admin-password"), "admin");
        database
            .query("INSERT INTO user (username, password) VALUES (?, ?)")
            .run("other", await lowCostPasswordHash("other-password"));
        database.query("INSERT INTO setting (key, value, type) VALUES ('trustProxy', 'true', 'general')").run();
        database.close();
        await addLowCostUsers(Array.from({ length: 100 }, (_, identity) => `ws-churn-${identity}`));
        port = await startApp();
        socket = await connectRealtime(port);
        // The attempts come from several addresses, so that only the limits of the names are reached.
        const connectFrom = (address: string) => connectRealtime(port, { "x-forwarded-for": address });
        expect(
            (
                await socket.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);

        const startedAt = performance.now();
        for (let attempt = 0; attempt < 19; attempt++) {
            await socket.request("login", { username: "admin", password: "wrong-password", token: "" });
        }
        const others = await Promise.all(
            Array.from({ length: 5 }, (_, index) => connectFrom(`203.0.113.${index + 1}`))
        );
        for (let identity = 0; identity < 100; identity++) {
            await others[identity % others.length].request("login", {
                username: `ws-churn-${identity}`,
                password: "wrong-password",
                token: "",
            });
        }
        socket = await connectFrom("203.0.113.6");
        const wsAttemptsAfterChurn = await Promise.all(
            Array.from({ length: 20 }, () =>
                socket.request("login", { username: "admin", password: "wrong-password", token: "" })
            )
        );
        expectBlocked(wsAttemptsAfterChurn, 19, startedAt, 3000);
        expect(
            await socket.request("login", { username: "admin", password: "admin-password", token: "" })
        ).toMatchObject({
            msg: "Too frequently, try again later.",
        });
    }, 120_000);
});
