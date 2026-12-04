// @ts-nocheck

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    basic,
    connectRealtime,
    ctx,
    lowCostPasswordHash,
    metrics,
    registerCleanup,
    startApp,
    stopApp,
} from "./harness";

registerCleanup();

describe("production auth, API key, and metrics boundaries", () => {
    test("throttles HTTP Basic and API-key attempts before verification", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-http-auth-concurrency-"));
        const port = await startApp();
        const socket = await connectRealtime(port);
        expect((await socket.request("setup", "admin", "admin-password")).ok).toBe(true);
        expect(
            (
                await socket.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);
        const basicResults = await Promise.all(
            Array.from({ length: 25 }, () => metrics(port, basic("admin", "wrong-password")))
        );
        const ownerKey = await socket.request("addAPIKey", { name: "burst key", active: 1, expires: null });
        expect(ownerKey.ok).toBe(true);

        const wrongKey = `${ownerKey.key.slice(0, -1)}${ownerKey.key.endsWith("a") ? "b" : "a"}`;
        const apiResults = await Promise.all(Array.from({ length: 65 }, () => metrics(port, basic("", wrongKey))));
        expect(basicResults.every((response) => response.status === 401)).toBe(true);
        expect(apiResults.every((response) => response.status === 401)).toBe(true);

        expect((await metrics(port, basic("admin", "admin-password"))).status).toBe(401);
        expect((await metrics(port, basic("", ownerKey.key))).status).toBe(401);
    }, 120_000);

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

        for (let index = 0; index < 21; index++) {
            await socket.request("login", {
                username: `missing-${index}`,
                password: "wrong-password",
                token: "",
            });
        }

        expect(
            (
                await socket.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);
    }, 120_000);

    test("uses the real WebSocket peer for source fallback despite rotated forwarding headers", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-ws-peer-source-"));
        const port = await startApp();
        const setup = await connectRealtime(port);
        expect((await setup.request("setup", "admin", "admin-password")).ok).toBe(true);
        const spoofedSockets = await Promise.all(
            Array.from({ length: 5 }, (_, index) =>
                connectRealtime(port, {
                    "x-forwarded-for": `203.0.113.${index + 1}`,
                    "x-real-ip": `198.51.100.${index + 1}`,
                })
            )
        );

        // The buckets refill in real time (200 source tokens per minute, one per
        // 300 ms), so each phase is sent as one burst instead of one request per
        // round trip. Sequential round trips let a loaded host refill a token
        // mid-phase and turned the exact counts below into a timing race.
        await Promise.all(
            Array.from({ length: 100 }, (_, identity) =>
                spoofedSockets[identity % spoofedSockets.length].request("login", {
                    username: `exact-${identity}`,
                    password: "wrong-password",
                    token: "",
                })
            )
        );

        const overflow = await Promise.all(
            Array.from({ length: 250 }, (_, attempt) =>
                spoofedSockets[attempt % spoofedSockets.length].request("login", {
                    username: `overflow-${attempt}`,
                    password: "wrong-password",
                    token: "",
                })
            )
        );

        const blocked = overflow.filter((result) => result.msg === "Too frequently, try again later.").length;
        expect(blocked).toBe(50);
        expect(overflow.length - blocked).toBe(200);
        expect(
            await spoofedSockets[0].request("login", {
                username: "admin",
                password: "admin-password",
                token: "",
            })
        ).toMatchObject({ msg: "Too frequently, try again later." });
    }, 120_000);

    test("preserves WebSocket, HTTP Basic, and API-key partial penalties through adversarial churn", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-rate-limit-churn-"));
        let port = await startApp();
        let socket = await connectRealtime(port);
        expect((await socket.request("setup", "admin", "admin-password")).ok).toBe(true);
        await stopApp();
        // The admin bucket refills one token every 3 s. With production-cost
        // hashes the 19 sequential wrong-password verifications below took long
        // enough on a loaded host to refill a token and break the exact count, so
        // both users get a low-cost Argon2id hash (verification cost is read from
        // the stored hash). The production parameters are covered in native-utils.
        const database = new Database(path.join(ctx.dataDir, "kuma.db"));
        database
            .query("UPDATE user SET password = ? WHERE username = ?")
            .run(await lowCostPasswordHash("admin-password"), "admin");
        database
            .query("INSERT INTO user (username, password) VALUES (?, ?)")
            .run("other", await lowCostPasswordHash("other-password"));
        database.close();
        port = await startApp();
        socket = await connectRealtime(port);
        expect(
            (
                await socket.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);

        for (let attempt = 0; attempt < 19; attempt++) {
            await socket.request("login", { username: "admin", password: "wrong-password", token: "" });
        }
        for (let identity = 0; identity < 100; identity++) {
            await socket.request("login", { username: `ws-churn-${identity}`, password: "wrong-password", token: "" });
        }
        const wsAttemptsAfterChurn = await Promise.all(
            Array.from({ length: 20 }, () =>
                socket.request("login", { username: "admin", password: "wrong-password", token: "" })
            )
        );
        expect(wsAttemptsAfterChurn.filter((result) => result.msg === "Too frequently, try again later.")).toHaveLength(
            19
        );
        expect(
            await socket.request("login", { username: "admin", password: "admin-password", token: "" })
        ).toMatchObject({
            msg: "Too frequently, try again later.",
        });

        for (let attempt = 0; attempt < 19; attempt++) {
            expect((await metrics(port, basic("admin", "wrong-password"))).status).toBe(401);
        }
        for (let identity = 0; identity < 100; identity++) {
            expect((await metrics(port, basic(`basic-churn-${identity}`, "wrong-password"))).status).toBe(401);
        }
        const basicAttemptsAfterChurn = await Promise.all(
            Array.from({ length: 10 }, () => metrics(port, basic("admin", "wrong-password")))
        );
        expect(basicAttemptsAfterChurn.every((response) => response.status === 401)).toBe(true);
        expect((await metrics(port, basic("admin", "admin-password"))).status).toBe(401);
        expect((await metrics(port, basic("other", "other-password"))).status).toBe(200);

        const ownerKey = await socket.request("addAPIKey", { name: "churn owner", active: 1, expires: null });
        const otherKey = await socket.request("addAPIKey", { name: "churn other", active: 1, expires: null });
        const wrongOwnerKey = `${ownerKey.key.slice(0, -1)}${ownerKey.key.endsWith("a") ? "b" : "a"}`;
        for (let attempt = 0; attempt < 59; attempt++) {
            expect((await metrics(port, basic("", wrongOwnerKey))).status).toBe(401);
        }
        for (let identity = 0; identity < 100; identity++) {
            const secret = "a".repeat(40);
            expect((await metrics(port, basic("", `uk${100_000 + identity}_${secret}`))).status).toBe(401);
        }
        const apiAttemptsAfterChurn = await Promise.all(
            Array.from({ length: 40 }, () => metrics(port, basic("", wrongOwnerKey)))
        );
        expect(apiAttemptsAfterChurn.every((response) => response.status === 401)).toBe(true);
        expect((await metrics(port, basic("", ownerKey.key))).status).toBe(401);
        expect((await metrics(port, basic("", otherKey.key))).status).toBe(200);
    }, 120_000);
});
