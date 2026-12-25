import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { makeRepositories } from "@/../test/repositories";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import type { Sqlite } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";

const [owner, disabled] = [1, 2];

let directory: string;
let store: SQLiteStore;
let runtime: ReturnType<typeof makeRepositories>;

const run = <A, E>(effect: Effect.Effect<A, E, AccountRepository | SessionRepository | Sqlite>) =>
    runtime.runPromise(effect);
const failure = async <A, E extends { _tag: string }>(
    effect: Effect.Effect<A, E, AccountRepository | SessionRepository | Sqlite>
) => {
    const result = await run(Effect.result(effect));
    return Result.isFailure(result) ? result.failure._tag : null;
};
const row = (id: number) =>
    store.getRow("SELECT password, twofa_status, twofa_secret, twofa_last_token FROM user WHERE id = ?", [id]);
const call = <A, E>(use: (accounts: AccountRepository["Service"]) => Effect.Effect<A, E>) =>
    run(AccountRepository.use(use));
const start = (userID: number) => run(SessionRepository.use((sessions) => sessions.start(userID)));
const has = (id: unknown, userID: number | null) => run(SessionRepository.use((sessions) => sessions.has(id, userID)));
const secret = () => run(SessionRepository.use((sessions) => sessions.secret));
const reset = () => run(SessionRepository.use((sessions) => sessions.resetSecret));
const settings = () => store.getAll("SELECT key, value, type FROM setting ORDER BY key");

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-accounts-"));
    store = new SQLiteStore({ modelMapping: {} });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("DELETE FROM setting");
    runtime = makeRepositories(store);
});

afterEach(async () => {
    await runtime.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const addAccounts = () =>
    store.exec(
        `INSERT INTO user (id, username, password, active)
         VALUES (${owner}, ' Owner ', 'hash', 1), (${disabled}, 'disabled', 'hash', 0)`
    );

test("the first account is added only once", async () => {
    const add = (name: string) => run(AccountRepository.use((accounts) => accounts.addFirst(name, "hash")));
    const none = () => run(AccountRepository.use((accounts) => accounts.none));
    expect(await none()).toBe(true);
    expect(await run(AccountRepository.use(({ first }) => first))).toBeUndefined();
    expect([await add("first"), await add("second"), await none()]).toEqual([true, false, false]);
    expect(await store.getAll("SELECT username, password, active FROM user")).toEqual([
        { username: "first", password: "hash", active: 1 },
    ]);
});

test("a disabled account counts as an account, but nobody finds it to log in", async () => {
    await addAccounts();
    await store.exec("DELETE FROM user WHERE id = ?", [owner]);
    const found = await run(
        AccountRepository.use((accounts) =>
            Effect.all({
                none: accounts.none,
                first: Effect.map(accounts.first, (account) => account?.id),
                find: Effect.map(accounts.find(disabled), (account) => account?.id),
                active: accounts.findActive(disabled),
                name: accounts.findActiveByName("disabled"),
                typedName: accounts.findActiveByTypedName("disabled"),
            })
        )
    );
    expect(found).toEqual({
        none: false,
        first: disabled,
        find: disabled,
        active: undefined,
        name: undefined,
        typedName: undefined,
    });
});

test("no other account takes the place of the first one if its ID cannot be read", async () => {
    await addAccounts();
    await store.exec("INSERT INTO user (id, username, password) VALUES (-9007199254740993, 'Owner', 'hash')");
    const found = await run(
        AccountRepository.use((accounts) =>
            Effect.all({
                none: accounts.none,
                added: accounts.addFirst("new", "hash"),
                first: accounts.first,
                typedName: accounts.findActiveByTypedName("Owner"),
            })
        )
    );
    expect(found).toEqual({ none: false, added: false, first: undefined, typedName: undefined });
});

test("spaces around a typed name do not count, but a token has the exact name", async () => {
    await addAccounts();
    const typed = (name: string) => run(AccountRepository.use((accounts) => accounts.findActiveByTypedName(name)));
    const exact = (name: unknown) => run(AccountRepository.use((accounts) => accounts.findActiveByName(name)));
    const account = { id: owner, username: " Owner ", password: "hash", twofa_status: 0, twofa_secret: null };
    expect([await typed("Owner"), await typed("  Owner"), await exact(" Owner ")]).toEqual([account, account, account]);
    expect([await typed("owner"), await exact("Owner")]).toEqual([undefined, undefined]);
    expect(await run(AccountRepository.use((accounts) => accounts.findActive(null)))).toBeUndefined();
});

test("a password is replaced only while the checked one is stored, and a reset replaces any", async () => {
    await addAccounts();
    const replace = (current: string, next: string) =>
        run(AccountRepository.use((accounts) => accounts.replacePassword(owner, current, next)));
    expect([await replace("other", "wrong"), await replace("hash", "new"), await replace("hash", "late")]).toEqual([
        false,
        true,
        false,
    ]);
    expect(await row(owner)).toMatchObject({ password: "new" });
    await run(AccountRepository.use((accounts) => accounts.resetPassword(owner, "reset")));
    expect(await row(owner)).toMatchObject({ password: "reset" });
    expect(await row(disabled)).toMatchObject({ password: "hash" });
});

test("2FA is prepared, turned on, used once per code, and turned off for one account", async () => {
    await addAccounts();
    const other = await row(disabled);

    expect(await call((accounts) => accounts.consumeToken(owner, "111111"))).toBe(true);
    expect(await call((accounts) => accounts.prepareTwoFactor(owner, "secret"))).toBe(true);
    expect(await row(owner)).toMatchObject({ twofa_status: 0, twofa_secret: "secret", twofa_last_token: null });

    expect(await call((accounts) => accounts.enableTwoFactor(owner, "older secret"))).toBe(false);
    expect(await call((accounts) => accounts.enableTwoFactor(owner, null))).toBe(false);
    expect(await call((accounts) => accounts.enableTwoFactor(owner, "secret"))).toBe(true);
    expect(await call((accounts) => accounts.enableTwoFactor(owner, "secret"))).toBe(false);
    expect(await call((accounts) => accounts.prepareTwoFactor(owner, "new secret"))).toBe(false);

    const codes = ["222222", "222222", "333333"];
    const used = await call((accounts) => Effect.forEach(codes, (code) => accounts.consumeToken(owner, code)));
    expect(used).toEqual([true, false, true]);
    expect(await row(owner)).toMatchObject({ twofa_status: 1, twofa_secret: "secret", twofa_last_token: "333333" });

    await call((accounts) => accounts.disableTwoFactor(owner));
    expect(await row(owner)).toMatchObject({ twofa_status: 0, twofa_secret: null, twofa_last_token: null });
    expect(await row(disabled)).toEqual(other);
});

describe("sessions", () => {
    test("belong to one account and end alone or together", async () => {
        const [first, second, third, other] = [
            await start(owner),
            await start(owner),
            await start(owner),
            await start(disabled),
        ];
        expect([await has(first, owner), await has(first, disabled), await has(first, null)]).toEqual([
            true,
            false,
            false,
        ]);

        await run(SessionRepository.use((sessions) => sessions.end(first, disabled)));
        expect(await has(first, owner)).toBe(true);
        await run(SessionRepository.use((sessions) => sessions.end(first, owner)));
        expect([await has(first, owner), await has(second, owner)]).toEqual([false, true]);

        await store.exec("INSERT INTO setting (key, value) VALUES ('other', '1')");
        await run(SessionRepository.use((sessions) => sessions.endAll(owner)));
        expect([await has(second, owner), await has(third, owner), await has(other, disabled)]).toEqual([
            false,
            false,
            true,
        ]);
        expect(await store.getCell("SELECT value FROM setting WHERE key = 'other'")).toBe("1");
    });

    test("have an ID that is a string", async () => {
        await store.exec("INSERT INTO setting (key, value) VALUES ('session:undefined', '1'), ('session:7', '1')");
        for (const id of [undefined, null, 7]) {
            expect(await has(id, owner)).toBe(false);
            await run(SessionRepository.use((sessions) => sessions.end(id, owner)));
        }
        expect(await settings()).toHaveLength(2);
    });

    test("are signed with one stored secret, which a reset replaces", async () => {
        expect(await secret()).toBeUndefined();
        const first = await reset();
        expect(first).toMatch(/^[A-Za-z0-9]{64}$/);
        expect(await secret()).toEqual({ value: first });
        const second = await reset();
        expect(second).not.toBe(first);
        expect(await settings()).toEqual([{ key: "jwtSecret", value: second, type: null }]);
    });
});

test("a database without the table has no account, and a write to it fails", async () => {
    await store.exec("DROP TABLE user");
    expect(await run(AccountRepository.use(({ none }) => none))).toBe(true);
    const writes = await Promise.all([
        failure(AccountRepository.use((accounts) => accounts.addFirst("first", "hash"))),
        failure(AccountRepository.use((accounts) => accounts.replacePassword(owner, "hash", "new"))),
        failure(AccountRepository.use((accounts) => accounts.disableTwoFactor(owner))),
    ]);
    expect(writes).toEqual(["SqliteError", "SqliteError", "SqliteError"]);
});

test("two servers that find no secret at their start use the same one", async () => {
    const otherStore = new SQLiteStore({ modelMapping: {} });
    await otherStore.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    const otherRuntime = makeRepositories(otherStore);
    const ensure = SessionRepository.use((sessions) => sessions.ensureSecret);
    try {
        // Both have looked before one of them stores a secret.
        const look = SessionRepository.use((sessions) => sessions.secret);
        expect([await run(look), await otherRuntime.runPromise(look)]).toEqual([undefined, undefined]);
        const [first, second] = await Promise.all([run(ensure), otherRuntime.runPromise(ensure)]);
        expect(first.isNew).not.toBe(second.isNew);
        expect(second.value).toBe(first.value);
        expect(await settings()).toEqual([{ key: "jwtSecret", value: first.value, type: null }]);
    } finally {
        await otherRuntime.dispose();
        await otherStore.close();
    }
});

test.each([null, ""])("a stored secret %p is replaced once, and any other one is kept", async (empty) => {
    await store.exec("INSERT INTO setting (key, value) VALUES ('jwtSecret', ?)", [empty]);
    const ensure = SessionRepository.use((sessions) => sessions.ensureSecret);
    const created = await run(ensure);
    expect(created).toEqual({ value: expect.stringMatching(/^[A-Za-z0-9]{64}$/), isNew: true });
    expect(await run(ensure)).toEqual({ ...created, isNew: false });
});

test("a refused write of a new secret keeps the old one", async () => {
    const secret = await run(SessionRepository.use((sessions) => sessions.resetSecret));
    await store.exec(
        "CREATE TRIGGER refuse BEFORE UPDATE ON setting BEGIN SELECT RAISE(ABORT, 'refused by the database'); END"
    );
    expect(await failure(SessionRepository.use((sessions) => sessions.resetSecret))).toBe("SqliteError");
    expect(await settings()).toEqual([{ key: "jwtSecret", value: secret, type: null }]);
});
