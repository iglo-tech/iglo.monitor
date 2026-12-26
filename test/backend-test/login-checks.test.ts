import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { totp } from "@/../test/integration-test/auth-security/harness";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";

const { admin } = accounts;
const tooMany = { ok: false, msg: "Too frequently, try again later." };
const invalidToken = { ok: false, msg: "authInvalidToken", msgi18n: true };

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
let cleanups: Array<{ mockRestore(): void }>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    let requests = 0;
    // Every request comes from another address, so that only the other limits count.
    const address = spyOn(handlers.server, "getClientIP").mockImplementation(async () => `198.51.100.${++requests}`);
    cleanups = [address];
});

afterEach(async () => {
    cleanups.forEach((spy) => spy.mockRestore());
    await handlers.dispose();
});

const login = (token = "", username = admin.username) =>
    client.request("login", { username, password: admin.password, token });

/** Turns two-factor authentication on and returns a valid code. */
async function enableTwoFactor() {
    const { uri } = await client.request("prepare2FA", admin.password);
    const code = totp(uri);
    expect(await client.request("verifyToken", code, admin.password)).toMatchObject({ valid: true });
    expect(await client.request("save2FA", admin.password)).toMatchObject({ ok: true });
    // The code was used for the setup.
    await handlers.store.exec("UPDATE user SET twofa_last_token = NULL WHERE id = ?", [admin.id]);
    await client.request("logout");
    return code;
}

async function sendWrongCodes(count: number) {
    for (let sent = 0; sent < count; sent++) {
        expect(await login("wrong")).toEqual(invalidToken);
    }
}

test("the codes of a login have the limit of the account", async () => {
    await login();
    const code = await enableTwoFactor();
    cleanups.push(spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(true)));
    await sendWrongCodes(30);
    expect(await login("wrong")).toEqual(tooMany);
    expect(await login(code)).toEqual(tooMany);
});

test("a correct code ends the penalty of the account", async () => {
    await login();
    const code = await enableTwoFactor();
    cleanups.push(spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(true)));
    await sendWrongCodes(25);
    expect(await login(code)).toMatchObject({ ok: true });
    await sendWrongCodes(25);
});

test("spaces and capital letters do not make another name for the limit", async () => {
    cleanups.push(spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(false)));
    const names = ["admin", " admin", "ADMIN ", "\tAdmin"];
    const answers: Array<{ msg?: unknown }> = [];
    for (let sent = 0; sent < 21; sent++) {
        answers.push(await login("", names[sent % names.length]));
    }
    expect(answers.map(({ msg }) => msg)).toEqual([
        ...Array.from({ length: 20 }, () => "authIncorrectCreds"),
        tooMany.msg,
    ]);
});

/** The account of the socket in the step after the last read of a login. */
function accountAfter<Args extends Array<never>, A, E>(work: (...args: Args) => Effect.Effect<A, E>) {
    const seen: Array<number | null> = [];
    const look = Effect.sync(() => queueMicrotask(() => seen.push(client.socket.userID)));
    const read = (...args: Args) => Effect.tap(work(...args), () => look);
    return { seen, read };
}

test("a login with a password belongs to the account right after its last check", async () => {
    const repository = await handlers.repositories.runPromise(AccountRepository);
    const { seen, read } = accountAfter(repository.find);
    cleanups.push(spyOn(repository, "find").mockImplementation(read));
    expect(await login()).toMatchObject({ ok: true });
    expect(seen).toEqual([admin.id]);
});

test("a login with a token belongs to the account right after its last check", async () => {
    const { token } = await login();
    client = await handlers.connect();
    const repository = await handlers.repositories.runPromise(SessionRepository);
    const { seen, read } = accountAfter(repository.has);
    cleanups.push(spyOn(repository, "has").mockImplementation(read));
    expect(await client.request("loginByToken", token)).toEqual({ ok: true });
    expect(seen).toEqual([admin.id]);
});

test("a token is refused once the stored password is another one, also if its session remains", async () => {
    const { token } = await login();
    const hash = await Bun.password.hash("another password", { algorithm: "argon2id", memoryCost: 256, timeCost: 1 });
    await handlers.store.exec("UPDATE user SET password = ? WHERE id = ?", [hash, admin.id]);
    const next = await handlers.connect();
    expect(await next.request("loginByToken", token)).toEqual(invalidToken);
    expect(next.socket.userID).toBeNull();
});

test("two-factor authentication is not turned on without a verified code", async () => {
    await login();
    const refused = { ok: false, msg: "Verify the 2FA token before enabling 2FA" };
    expect(await client.request("save2FA", admin.password)).toEqual(refused);
    await client.request("prepare2FA", admin.password);
    expect(await client.request("save2FA", admin.password)).toEqual(refused);
    expect(await handlers.store.getCell("SELECT twofa_status FROM user WHERE id = ?", [admin.id])).toBe(0);
});

test.each(["", "not a hash", "$argon2id$broken"])(
    "an account with the unreadable password %p costs a whole check",
    async (stored) => {
        await handlers.store.exec("UPDATE user SET password = ? WHERE id = ?", [stored, admin.id]);
        const check = spyOn(Bun.password, "verify");
        cleanups.push(check);
        expect(await login()).toMatchObject({ msg: "authIncorrectCreds" });
        expect(check).toHaveBeenLastCalledWith(admin.password, passwordHash.placeholder);
    }
);
