import * as Effect from "effect/Effect";
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSession, login } from "@/server/auth";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import passwordHash from "@/server/password-hash";
import jwt from "@/server/jwt";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { checkLogin } from "@/server/socket-auth";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";

const directories: Array<string> = [];

async function createStore() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-auth-settings-"));
    directories.push(directory);
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    return store;
}

afterEach(async () => {
    for (const directory of directories.splice(0)) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

describe("auth and settings storage injection", () => {
    test("rejects an unauthenticated socket", () => {
        expect(() => checkLogin({ userID: null })).toThrow("You are not logged in.");
        expect(() => checkLogin({ userID: 1 })).not.toThrow();
    });

    test("keeps auth, persistent sessions, 2FA, and settings isolated per store", async () => {
        const first = await createStore();
        const second = await createStore();
        const firstSettings = makeSettings(first);
        const secondSettings = makeSettings(second);
        const firstRepositories = makeRepositories(first);
        const secondRepositories = makeRepositories(second);
        const password = "correct horse battery staple";
        const hash = await passwordHash.generate(password);

        try {
            await first.exec("INSERT INTO user (id, username, password, active, twofa_status) VALUES (?, ?, ?, ?, ?)", [
                1,
                "admin",
                hash,
                1,
                1,
            ]);
            await second.exec(
                "INSERT INTO user (id, username, password, active, twofa_status) VALUES (?, ?, ?, ?, ?)",
                [1, "admin", hash, 1, 1]
            );

            await firstSettings.set("entryPage", "first", "general");
            expect(await secondSettings.get("entryPage")).toBeNull();
            const work = login("admin", password, Effect.never);
            expect((await firstRepositories.runPromise(DatabaseMaintenance.use((gate) => gate.run(work))))?.id).toBe(1);
            expect(
                await secondRepositories.runPromise(SessionRepository.use((sessions) => sessions.has("missing", 1)))
            ).toBe(false);

            const session = await firstRepositories.runPromise(
                createSession({ id: 1, username: "admin", password: hash }, "jwt-secret")
            );
            expect(
                await firstRepositories.runPromise(SessionRepository.use((sessions) => sessions.has(session.id, 1)))
            ).toBe(true);
            expect(
                await secondRepositories.runPromise(SessionRepository.use((sessions) => sessions.has(session.id, 1)))
            ).toBe(false);

            await firstRepositories.runPromise(AccountRepository.use((accounts) => accounts.disableTwoFactor(1)));
            expect(await first.getCell("SELECT twofa_status FROM user WHERE id = ?", [1])).toBe(0);
            expect(await second.getCell("SELECT twofa_status FROM user WHERE id = ?", [1])).toBe(1);

            const created = await firstRepositories.runPromise(SessionRepository.use(({ resetSecret }) => resetSecret));
            const jwtSecret = await first.getCell("SELECT value FROM setting WHERE `key` = ?", ["jwtSecret"]);
            expect(jwtSecret).toBe(created);
            expect(jwtSecret).toMatch(/^[A-Za-z0-9]{64}$/);
            expect(jwt.verify(jwt.sign({ user: "admin" }, created), created)).toEqual({ user: "admin" });
            expect(await second.getCell("SELECT value FROM setting WHERE `key` = ?", ["jwtSecret"])).toBeNull();
        } finally {
            await firstSettings.dispose();
            await secondSettings.dispose();
            await firstRepositories.dispose();
            await secondRepositories.dispose();
            await first.close();
            await second.close();
        }
    });
});
