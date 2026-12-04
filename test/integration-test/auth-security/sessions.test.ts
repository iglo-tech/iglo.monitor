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
    totp,
} from "./harness";

registerCleanup();

describe("production auth, API key, and metrics boundaries", () => {
    test("claims setup before hashing and releases the claim after concurrent setup attempts", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-setup-concurrency-"));
        const port = await startApp();
        const results = await Promise.all(
            Array.from({ length: 32 }, async (_, index) => {
                const socket = await connectRealtime(port);
                return socket.request("setup", `admin-${index}`, `Setup-password-${index}!`);
            })
        );

        expect(results.filter((result) => result.ok)).toHaveLength(1);
        const database = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(database.query("SELECT COUNT(*) AS count FROM user").get().count).toBe(1);
        database.close();
    }, 120_000);

    test("setup, persistent sessions, ownership, and secret redaction", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-auth-security-"));
        let port = await startApp();
        const first = await connectRealtime(port);
        const second = await connectRealtime(port);

        expect((await first.request("setup", "", "valid-password")).ok).toBe(false);
        expect((await first.request("setup", "x".repeat(256), "valid-password")).ok).toBe(false);
        expect((await first.request("setup", "admin", "")).ok).toBe(false);

        const setups = await Promise.all([
            first.request("setup", "admin-a", "admin-a-password"),
            second.request("setup", "admin-b", "admin-b-password"),
        ]);
        expect(setups.filter((result) => result.ok)).toHaveLength(1);

        const winner = setups[0].ok
            ? { socket: first, username: "admin-a", password: "admin-a-password" }
            : { socket: second, username: "admin-b", password: "admin-b-password" };
        const login = await winner.socket.request("login", {
            username: winner.username,
            password: winner.password,
            token: "",
        });
        expect(login.ok).toBe(true);

        await winner.socket.request("logout");
        const replaySocket = await connectRealtime(port);
        expect((await replaySocket.request("loginByToken", login.token)).ok).toBe(false);

        const freshLogin = await winner.socket.request("login", {
            username: winner.username,
            password: winner.password,
            token: "",
        });
        expect(freshLogin.ok).toBe(true);

        await stopApp();
        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        expect(db.query("SELECT * FROM setting WHERE `key` LIKE 'session:%'").all()).toHaveLength(1);
        const ownerID = db.query("SELECT id FROM user WHERE username = ?").get(winner.username).id;
        db.query(
            `
                INSERT INTO monitor (
                    name, active, user_id, interval, url, type, manual_status,
                    kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes, conditions
                ) VALUES (?, 1, ?, 60, ?, 'manual', 1, '[]', '{}', '[]', '[]')
            `
        ).run('quoted \\"monitor\\"\nname', ownerID, "https://user:password@example.invalid/private?token=secret");
        db.query("INSERT INTO user (username, password) VALUES (?, ?)").run(
            "other-user",
            await lowCostPasswordHash("other-user-password")
        );
        db.close();

        port = await startApp();
        const restarted = await connectRealtime(port);
        expect(await restarted.request("loginByToken", freshLogin.token)).toEqual({ ok: true });

        const basicMetrics = await metrics(port, basic(winner.username, winner.password));
        expect(basicMetrics.status).toBe(200);
        expect(basicMetrics.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
        const body = await basicMetrics.text();
        expect(body).toContain("# HELP monitor_status");
        expect(body).toContain('monitor_name="quoted \\\\\\\"monitor\\\\\\\"\\nname"');
        expect(body).not.toContain("password");
        expect(body).not.toContain("token=secret");

        expect((await metrics(port, `Bearer ${freshLogin.token}`)).status).toBe(401);
        expect((await metrics(port, null, `?api_key=${freshLogin.token}`)).status).toBe(401);
        expect((await metrics(port, null)).status).toBe(401);

        const ownerKey = await restarted.request("addAPIKey", {
            name: "owner key",
            active: 1,
            expires: null,
        });
        expect(ownerKey).toMatchObject({ ok: true });
        const ownerKeyMetrics = await metrics(port, basic("", ownerKey.key));
        expect(ownerKeyMetrics.status).toBe(200);
        expect(await ownerKeyMetrics.text()).not.toContain(ownerKey.key);
        expect((await metrics(port, basic("", ownerKey.key.replace(/^uk/, "xx")))).status).toBe(401);
        expect((await metrics(port, `bAsIc ${Buffer.from(`:${ownerKey.key}`).toString("base64")}`)).status).toBe(200);
        expect(
            (
                await fetch(`http://127.0.0.1:${port}/metrics`, {
                    headers: [
                        ["authorization", basic("", ownerKey.key)],
                        ["authorization", basic("", "wrong-key")],
                    ],
                })
            ).status
        ).toBe(401);
        const ownerKeySecret = ownerKey.key.split("_")[1];
        const nonCanonicalKeys = [
            `uk000${ownerKey.keyID}_${ownerKeySecret}`,
            `uk0_${ownerKeySecret}`,
            `UK${ownerKey.keyID}_${ownerKeySecret}`,
            `${ownerKey.key} `,
            `${ownerKey.key}x`,
            `${ownerKey.key}?query=secret`,
        ];
        for (const malformedKey of nonCanonicalKeys) {
            expect((await metrics(port, basic("", malformedKey))).status).toBe(401);
        }
        expect((await metrics(port, `Bearer ${ownerKey.key}`)).status).toBe(401);
        expect((await metrics(port, null, `?api_key=${ownerKey.key}`)).status).toBe(401);
        expect(
            (
                await fetch(`http://127.0.0.1:${port}/metrics`, {
                    headers: { cookie: `api_key=${ownerKey.key}` },
                })
            ).status
        ).toBe(401);
        const keyDatabase = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        const storedOwnerKey = keyDatabase.query("SELECT key, user_id FROM api_key WHERE id = ?").get(ownerKey.keyID);
        keyDatabase.close();
        expect(storedOwnerKey.key).not.toContain(ownerKey.key.split("_")[1]);
        expect(storedOwnerKey.key).toStartWith("$argon2id$");
        expect(storedOwnerKey.user_id).toBe(ownerID);
        const concurrentMetrics = await Promise.all(
            Array.from({ length: 20 }, () => metrics(port, basic("", ownerKey.key)))
        );
        expect(concurrentMetrics.every((response) => response.status === 200)).toBe(true);
        const headMetrics = await fetch(`http://127.0.0.1:${port}/metrics`, {
            method: "HEAD",
            headers: { authorization: basic("", ownerKey.key) },
        });
        expect(headMetrics.status).toBe(200);
        expect(await headMetrics.text()).toBe("");
        const ownerList = await restarted.request("getAPIKeyList");
        expect(ownerList.ok).toBe(true);

        await restarted.request("disableAPIKey", ownerKey.keyID);
        expect((await metrics(port, basic("", ownerKey.key))).status).toBe(401);
        await restarted.request("enableAPIKey", ownerKey.keyID);
        expect((await metrics(port, basic("", ownerKey.key))).status).toBe(200);

        const expiredKey = await restarted.request("addAPIKey", {
            name: "expired key",
            active: 1,
            expires: "2000-01-01 00:00:00",
        });
        expect(expiredKey.ok).toBe(true);
        expect((await metrics(port, basic("", expiredKey.key))).status).toBe(401);

        const other = await connectRealtime(port);
        expect(
            (
                await other.request("login", {
                    username: "other-user",
                    password: "other-user-password",
                    token: "",
                })
            ).ok
        ).toBe(true);
        const otherKey = await other.request("addAPIKey", {
            name: "other key",
            active: 1,
            expires: null,
        });
        const otherMetrics = await metrics(port, basic("", otherKey.key));
        expect(otherMetrics.status).toBe(200);
        expect(await otherMetrics.text()).not.toContain("quoted");

        await restarted.request("disableAPIKey", otherKey.keyID);
        expect((await metrics(port, basic("", otherKey.key))).status).toBe(200);

        await other.request("disableAPIKey", otherKey.keyID);
        expect((await metrics(port, basic("", otherKey.key))).status).toBe(401);
        await other.request("enableAPIKey", otherKey.keyID);
        expect((await metrics(port, basic("", otherKey.key))).status).toBe(200);
        await other.request("deleteAPIKey", otherKey.keyID);
        expect((await metrics(port, basic("", otherKey.key))).status).toBe(401);
        await restarted.request("deleteAPIKey", ownerKey.keyID);
        expect((await metrics(port, basic("", ownerKey.key))).status).toBe(401);
    }, 120_000);

    test("private events, password changes, and 2FA reject invalid and replayed credentials", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-password-2fa-"));
        const port = await startApp();
        const socket = await connectRealtime(port);

        expect(await socket.request("getSettings")).toEqual({ ok: false, msg: "You are not logged in." });
        expect((await socket.request("setup", "admin", "admin-password")).ok).toBe(true);

        const wrongUser = await socket.request("login", {
            username: "missing",
            password: "admin-password",
            token: "",
        });
        const wrongPassword = await socket.request("login", {
            username: "admin",
            password: "wrong-password",
            token: "",
        });
        expect(wrongUser).toEqual(wrongPassword);

        const login = await socket.request("login", {
            username: "admin",
            password: "admin-password",
            token: "",
        });
        expect(login.ok).toBe(true);
        expect(
            (
                await socket.request("changePassword", {
                    currentPassword: "wrong-password",
                    newPassword: "new-admin-password",
                })
            ).ok
        ).toBe(false);
        const changed = await socket.request("changePassword", {
            currentPassword: "admin-password",
            newPassword: "new-admin-password",
        });
        expect(changed.ok).toBe(true);

        const oldSession = await connectRealtime(port);
        expect((await oldSession.request("loginByToken", login.token)).ok).toBe(false);
        expect(
            (
                await oldSession.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(false);
        expect((await oldSession.request("loginByToken", changed.token)).ok).toBe(true);

        expect((await socket.request("prepare2FA", "wrong-password")).ok).toBe(false);
        const prepared = await socket.request("prepare2FA", "new-admin-password");
        expect(prepared.ok).toBe(true);
        expect((await socket.request("save2FA", "new-admin-password")).ok).toBe(false);
        expect((await socket.request("verifyToken", "000000", "new-admin-password")).valid).toBe(false);

        const token = totp(prepared.uri);
        expect((await socket.request("verifyToken", token, "new-admin-password")).valid).toBe(true);
        expect((await socket.request("verifyToken", token, "new-admin-password")).valid).toBe(false);
        expect((await socket.request("save2FA", "new-admin-password")).ok).toBe(true);

        await socket.request("logout");
        const twoFactorLogin = await connectRealtime(port);
        expect(
            await twoFactorLogin.request("login", {
                username: "admin",
                password: "new-admin-password",
                token: "",
            })
        ).toEqual({ tokenRequired: true });
        expect(
            (
                await twoFactorLogin.request("login", {
                    username: "admin",
                    password: "new-admin-password",
                    token: "000000",
                })
            ).ok
        ).toBe(false);

        const nextToken = totp(prepared.uri, 1);
        expect(
            (
                await twoFactorLogin.request("login", {
                    username: "admin",
                    password: "new-admin-password",
                    token: nextToken,
                })
            ).ok
        ).toBe(true);
        const replay = await connectRealtime(port);
        expect(
            (
                await replay.request("login", {
                    username: "admin",
                    password: "new-admin-password",
                    token: nextToken,
                })
            ).ok
        ).toBe(false);
        expect((await twoFactorLogin.request("disable2FA", "wrong-password")).ok).toBe(false);
        expect((await twoFactorLogin.request("disable2FA", "new-admin-password")).ok).toBe(true);
        const twoFactorDatabase = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        const disabledTwoFactor = twoFactorDatabase
            .query("SELECT twofa_status, twofa_secret, twofa_last_token FROM user WHERE username = 'admin'")
            .get();
        twoFactorDatabase.close();
        expect(disabledTwoFactor).toEqual({ twofa_status: 0, twofa_secret: null, twofa_last_token: null });
    }, 120_000);

    test("consumes one concurrent TOTP login code before issuing a session", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-totp-concurrency-"));
        const port = await startApp();
        const setupSocket = await connectRealtime(port);
        expect((await setupSocket.request("setup", "admin", "admin-password")).ok).toBe(true);
        expect(
            (
                await setupSocket.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);

        const prepared = await setupSocket.request("prepare2FA", "admin-password");
        expect(prepared.ok).toBe(true);
        const setupToken = totp(prepared.uri);
        expect((await setupSocket.request("verifyToken", setupToken, "admin-password")).valid).toBe(true);
        expect((await setupSocket.request("save2FA", "admin-password")).ok).toBe(true);
        await setupSocket.request("logout");

        const loginToken = totp(prepared.uri, 1);
        const first = await connectRealtime(port);
        const second = await connectRealtime(port);
        const results = await Promise.all(
            [first, second].map((socket) =>
                socket.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: loginToken,
                })
            )
        );

        expect(results.filter((result) => result.ok)).toHaveLength(1);
        expect(results.filter((result) => !result.ok)).toHaveLength(1);
        const winner = results.find((result) => result.ok);
        const database = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(database.query("SELECT `key` FROM setting WHERE `key` LIKE 'session:%'").all()).toHaveLength(1);
        database.close();

        const replay = await connectRealtime(port);
        expect((await replay.request("loginByToken", winner.token)).ok).toBe(true);
    }, 120_000);

    test("binds a pending 2FA secret to its socket and rejects replacement saves", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-2fa-socket-state-"));
        const port = await startApp();
        const first = await connectRealtime(port);
        expect((await first.request("setup", "admin", "admin-password")).ok).toBe(true);
        expect(
            (
                await first.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);

        const second = await connectRealtime(port);
        expect(
            (
                await second.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(true);

        const preparedA = await first.request("prepare2FA", "admin-password");
        expect(preparedA.ok).toBe(true);

        const tokenA = totp(preparedA.uri);
        expect((await first.request("verifyToken", tokenA, "admin-password")).valid).toBe(true);
        expect((await first.request("verifyToken", tokenA, "admin-password")).valid).toBe(false);

        const preparedB = await second.request("prepare2FA", "admin-password");
        expect(preparedB.ok).toBe(true);
        expect(preparedA.uri).not.toBe(preparedB.uri);
        const resetDatabase = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(resetDatabase.query("SELECT twofa_last_token FROM user WHERE username = 'admin'").get()).toEqual({
            twofa_last_token: null,
        });
        resetDatabase.close();

        expect((await first.request("save2FA", "admin-password")).ok).toBe(false);

        const database = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(database.query("SELECT twofa_status FROM user WHERE username = 'admin'").get().twofa_status).toBe(0);
        database.close();

        const tokenB = totp(preparedB.uri, tokenA === totp(preparedB.uri) ? 1 : 0);
        expect((await second.request("verifyToken", tokenB, "admin-password")).valid).toBe(true);
        expect((await second.request("save2FA", "admin-password")).ok).toBe(true);

        first.socket.close();
        expect((await second.request("disable2FA", "admin-password")).ok).toBe(true);
        const cleanupDatabase = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        expect(
            cleanupDatabase
                .query("SELECT twofa_status, twofa_secret, twofa_last_token FROM user WHERE username = 'admin'")
                .get()
        ).toEqual({ twofa_status: 0, twofa_secret: null, twofa_last_token: null });
        cleanupDatabase.close();
    }, 120_000);

    test("disabled authentication requires a password to enter and restores the boundary when re-enabled", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-disabled-auth-"));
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

        expect((await socket.request("setSettings", { disableAuth: true }, "wrong-password")).ok).toBe(false);
        expect((await socket.request("setSettings", { disableAuth: true }, "admin-password")).ok).toBe(true);
        expect((await metrics(port, null)).status).toBe(200);

        const autoLogin = await connectRealtime(port);
        expect((await autoLogin.request("getSettings")).ok).toBe(true);
        expect((await autoLogin.request("setSettings", { disableAuth: false }, "")).ok).toBe(true);

        const protectedAgain = await connectRealtime(port);
        expect(await protectedAgain.request("getSettings")).toEqual({
            ok: false,
            msg: "You are not logged in.",
        });
        expect((await metrics(port, null)).status).toBe(401);
    }, 120_000);
});
