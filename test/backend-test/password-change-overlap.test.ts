import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import * as Effect from "effect/Effect";
import { createSession } from "@/server/auth";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { encodeSecretForUri } from "@/server/totp";
import {
    accounts,
    afterSessionStart,
    createSocketHandlers,
    duringPasswordCheck,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { totp } from "@/../test/integration-test/auth-security/harness";

const { admin } = accounts;
const newPassword = "another correct horse battery staple";
const secondPassword = "yet another correct horse battery staple";
const credentials = { username: admin.username, password: admin.password };

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
/** Is logged in and changes the password. */
let changer: Client;
/** Uses the old password meanwhile. */
let client: Client;

const changePassword = (by: Client, password = newPassword) =>
    by.request("changePassword", { currentPassword: admin.password, newPassword: password });
const storedPassword = async () =>
    String(await handlers.store.getCell("SELECT password FROM user WHERE id = ?", [admin.id]));
const accepts = async (password: string) => Effect.runPromise(passwordHash.verify(password, await storedPassword()));
const sessions = () => handlers.store.getCol("SELECT key FROM setting WHERE key LIKE 'session:%'");

beforeEach(async () => {
    handlers = await createSocketHandlers();
    changer = await handlers.connect();
    client = await handlers.connect();
    expect(await changer.loginAs(admin)).toEqual({ ok: true });
});

afterEach(() => handlers.dispose());

/** The points of a login at which another client changes the account. */
const loginSteps = {
    "while the password is checked": duringPasswordCheck,
    "while the session is stored": (action: () => ReturnType<typeof changePassword>) =>
        afterSessionStart(handlers, action),
};

describe.each(Object.entries(loginSteps))("a password change %s", (_name, spyOnStep) => {
    test.each([false, true])("refuses the login, with two-factor authentication: %p", async (twoFactor) => {
        const secret = "test-two-factor-secret";
        const token = totp(`otpauth://totp/test?secret=${encodeSecretForUri(secret)}`);
        await handlers.store.exec("UPDATE user SET twofa_status = ?, twofa_secret = ? WHERE id = ?", [
            Number(twoFactor),
            secret,
            admin.id,
        ]);
        const step = await spyOnStep(() => changePassword(changer));
        let reply;
        try {
            reply = await client.request("login", { ...credentials, ...(twoFactor && { token }) });
        } finally {
            step.mockRestore();
        }
        expect({ reply, userID: client.socket.userID, sessions: await sessions() }).toEqual({
            reply: { ok: false, msg: "authIncorrectCreds", msgi18n: true },
            userID: null,
            sessions: [`session:${changer.socket.sessionID}`],
        });
        expect(await accepts(newPassword)).toBe(true);
    });
});

describe.each(Object.entries(loginSteps))("2FA that is turned on %s", (_name, spyOnStep) => {
    test("makes the login ask for a code", async () => {
        const { uri } = await changer.request("prepare2FA", admin.password);
        const setupToken = totp(uri);
        expect(await changer.request("verifyToken", setupToken, admin.password)).toEqual({ ok: true, valid: true });
        const step = await spyOnStep(async () => {
            const saved = await changer.request("save2FA", admin.password);
            expect(saved).toMatchObject({ ok: true });
            return saved;
        });
        let reply;
        try {
            reply = await client.request("login", credentials);
        } finally {
            step.mockRestore();
        }
        expect({ reply, userID: client.socket.userID, sessions: await sessions() }).toEqual({
            reply: { tokenRequired: true },
            userID: null,
            sessions: [`session:${changer.socket.sessionID}`],
        });
        expect(await client.request("login", credentials)).toEqual({ tokenRequired: true });
    });
});

test("a password change refuses a login by token that has not checked its session yet", async () => {
    const { repositories } = handlers;
    const [user, sessions] = await Promise.all([
        repositories.runPromise(AccountRepository.use((accounts) => accounts.find(admin.id))),
        repositories.runPromise(SessionRepository),
    ]);
    if (!user) {
        throw new Error("There is no account");
    }
    const { token } = await repositories.runPromise(createSession(user, "test-secret"));
    let changed;
    // The password change checks its own session with the same function, so the original is back by then.
    const check = spyOn(sessions, "has").mockImplementationOnce((...args) =>
        Effect.andThen(
            Effect.promise(async () => {
                changed = await changePassword(changer);
            }),
            sessions.has(...args)
        )
    );
    try {
        expect(await client.request("loginByToken", token)).toMatchObject({ ok: false, msg: "authInvalidToken" });
    } finally {
        check.mockRestore();
    }
    expect(changed).toMatchObject({ ok: true });
    expect(client.socket.userID).toBeNull();
});

describe("two password changes at once", () => {
    beforeEach(async () => {
        expect(await client.loginAs(admin)).toEqual({ ok: true });
    });

    test("only the first one is stored", async () => {
        const { generate } = passwordHash;
        let first;
        const hashed = spyOn(passwordHash, "generate").mockImplementationOnce(async (plain) => {
            first = await changePassword(changer);
            return generate(plain);
        });
        let second;
        try {
            second = await changePassword(client, secondPassword);
        } finally {
            hashed.mockRestore();
        }
        expect({ first, second, firstIsStored: await accepts(newPassword) }).toMatchObject({
            first: { ok: true },
            second: { ok: false },
            firstIsStored: true,
        });
        expect(await sessions()).toEqual([`session:${changer.socket.sessionID}`]);
    });

    test("without a forced order, only one client is told OK, and its password is stored", async () => {
        const [first, second] = await Promise.all([changePassword(changer), changePassword(client, secondPassword)]);
        const stored = { first: await accepts(newPassword), second: await accepts(secondPassword) };
        expect(stored).toEqual({ first: Boolean(first.ok), second: Boolean(second.ok) });
    });
});

describe("a password hash of an old version", () => {
    beforeEach(async () => {
        const digest = createHmac("sha1", "salt").update(admin.password).digest("hex");
        await handlers.store.exec("UPDATE user SET password = ? WHERE id = ?", [`sha1$salt$1$${digest}`, admin.id]);
    });

    test("is replaced at login, and the token of that login works", async () => {
        const { ok, token } = await client.request("login", credentials);
        expect(ok).toBe(true);
        expect(await storedPassword()).toStartWith("$argon2id$");
        const next = await handlers.connect();
        expect(await next.request("loginByToken", token)).toEqual({ ok: true });
    });

    test("does not bring the old password back after a password change", async () => {
        const { generate } = passwordHash;
        const rehash = spyOn(passwordHash, "generate").mockImplementationOnce(async (plain) => {
            await changePassword(changer);
            return generate(plain);
        });
        try {
            const { ok } = await client.request("login", credentials);
            expect({ ok, old: await accepts(admin.password), new: await accepts(newPassword) }).toEqual({
                ok: false,
                old: false,
                new: true,
            });
        } finally {
            rehash.mockRestore();
        }
    });

    test("does not stop two logins at once", async () => {
        const second = await handlers.connect();
        const replies = await Promise.all([client.request("login", credentials), second.request("login", credentials)]);
        expect(replies.map(({ ok }) => ok)).toEqual([true, true]);
    });

    test("does not stop a password change when a login replaces it meanwhile", async () => {
        const check = duringPasswordCheck(() => client.request("login", credentials));
        try {
            expect(await changePassword(changer)).toMatchObject({ ok: true });
        } finally {
            check.mockRestore();
        }
        expect(await accepts(newPassword)).toBe(true);
    });
});
