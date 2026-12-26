import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { record } from "@/../test/integration-test/contracts/harness";
import { connectRealtime, ctx, registerCleanup, runAdminScript, startApp, stopApp, totp } from "./harness";

registerCleanup();

describe("production authentication boundaries", () => {
    test("a successful legacy SHA-1 login migrates the stored password to Argon2id", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-legacy-password-"));
        let port = await startApp();
        const setupSocket = await connectRealtime(port);
        expect((await setupSocket.request("setup", "admin", "initial-password")).ok).toBe(true);
        await stopApp();

        const password = "legacy-password";
        const salt = "legacy-salt";
        const digest = createHmac("sha1", salt).update(password).digest("hex");
        const legacyHash = `sha1$${salt}$1$${digest}`;
        const db = new Database(path.join(ctx.dataDir, "kuma.db"));
        db.query("UPDATE user SET password = ? WHERE username = 'admin'").run(legacyHash);
        db.close();

        port = await startApp();
        const loginSocket = await connectRealtime(port);
        expect(
            (
                await loginSocket.request("login", {
                    username: "admin",
                    password,
                    token: "",
                })
            ).ok
        ).toBe(true);
        await stopApp();

        const migratedDatabase = new Database(path.join(ctx.dataDir, "kuma.db"), { readonly: true });
        const { password: migratedHash } = record(
            migratedDatabase.query("SELECT password FROM user WHERE username = 'admin'").get()
        );
        migratedDatabase.close();
        expect(migratedHash).toStartWith("$argon2id$");
        expect(migratedHash).not.toBe(legacyHash);
    }, 120_000);

    test("admin CLIs remove 2FA and reset the password in the production database", async () => {
        ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-admin-cli-"));
        let port = await startApp();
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
        const prepared = await socket.request("prepare2FA", "admin-password");
        const token = totp(prepared.uri);
        expect((await socket.request("verifyToken", token, "admin-password")).valid).toBe(true);
        expect((await socket.request("save2FA", "admin-password")).ok).toBe(true);
        await stopApp();

        await runAdminScript("scripts/admin/remove-2fa.ts", [`--data-dir=${ctx.dataDir}`], "y\n");
        port = await startApp();
        const noTwoFactor = await connectRealtime(port);
        expect(
            await noTwoFactor.request("login", {
                username: "admin",
                password: "admin-password",
                token: "",
            })
        ).toMatchObject({ ok: true });
        await stopApp();

        await runAdminScript("scripts/admin/reset-password.ts", [
            `--data-dir=${ctx.dataDir}`,
            "--new-password=reset-password",
        ]);
        port = await startApp();
        const resetPassword = await connectRealtime(port);
        expect(
            (
                await resetPassword.request("login", {
                    username: "admin",
                    password: "admin-password",
                    token: "",
                })
            ).ok
        ).toBe(false);
        expect(
            (
                await resetPassword.request("login", {
                    username: "admin",
                    password: "reset-password",
                    token: "",
                })
            ).ok
        ).toBe(true);
    }, 120_000);
});
