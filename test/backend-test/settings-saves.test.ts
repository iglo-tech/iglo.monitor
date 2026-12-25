import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import {
    accounts,
    createSocketHandlers,
    duringPasswordCheck,
    interruptions,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import passwordHash from "@/server/password-hash";
import { AuthLimits } from "@/server/services/auth-limits";

const { admin } = accounts;
const saved = { ok: true, msg: "Saved.", msgi18n: true };
const tooMany = { ok: false, msg: "Too frequently, try again later." };
const newPassword = "another correct horse battery staple";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
let token: string | undefined;

const stored = () => handlers.store.getCell("SELECT value FROM setting WHERE key = 'disableAuth'");

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    ({ token } = await client.request("login", { username: admin.username, password: admin.password }));
});

afterEach(() => handlers.dispose());

/** Lets the checks of passwords wait until the test ends them. */
function holdChecks() {
    const check = Promise.withResolvers<boolean>();
    const verify = spyOn(passwordHash, "verify").mockImplementation(() => check.promise);
    return { end: () => check.resolve(true), [Symbol.dispose]: () => verify.mockRestore() };
}

test("saves of two clients are applied in the order in which they arrive", async () => {
    const second = await handlers.connect();
    await second.loginAs(admin);
    using held = holdChecks();
    const off = client.request("setSettings", { disableAuth: true }, admin.password);
    const on = second.request("setSettings", { disableAuth: false }, "");
    await Bun.sleep(50);
    expect(await stored()).toBeNull();
    held.end();
    expect(await Promise.all([off, on])).toEqual([saved, saved]);
    expect(await stored()).toBe("false");
});

test("a save that is refused lets the next one go on", async () => {
    const wrong = client.request("setSettings", { disableAuth: true }, "wrong");
    const next = client.request("setSettings", { disableAuth: false }, "");
    expect(await Promise.all([wrong, next])).toEqual([{ ok: false, msg: "Incorrect current password" }, saved]);
});

test("a cleanup does not get stuck between a save that checks a password and one that waits for it", async () => {
    using held = holdChecks();
    // The only place for the checks of logged-in clients is taken, so the first save waits for it.
    const check = client.request("prepare2FA", admin.password);
    await Bun.sleep(20);
    const saves = [
        client.request("setSettings", { disableAuth: true }, admin.password),
        client.request("setSettings", { disableAuth: false }, ""),
    ];
    await Bun.sleep(20);
    const cleanup = handlers.repositories.runPromise(DatabaseMaintenance.use((gate) => gate.maintain(Effect.void)));
    held.end();
    expect(await check).toMatchObject({ ok: true });
    await cleanup;
    expect(await Promise.all(saves)).toEqual([saved, saved]);
    expect(await stored()).toBe("false");
});

const endings: typeof interruptions = [
    ...interruptions,
    [
        "a logout in another tab with the same session",
        async () => {
            const tab = await handlers.connect();
            expect(await tab.request("loginByToken", token)).toEqual({ ok: true });
            return tab.request("logout");
        },
    ],
];

test.each(endings)("after %s during the check of the password, authentication stays on", async (_name, interrupt) => {
    const check = duringPasswordCheck(() => interrupt(client));
    try {
        const answer = await client.request("setSettings", { disableAuth: true }, admin.password);
        expect(answer).toEqual({ ok: false, msg: "You are not logged in." });
        expect(check).toHaveBeenCalledTimes(1);
    } finally {
        check.mockRestore();
    }
    expect(await stored()).toBeNull();
});

test("after a logout while a save waits for the check of another client, authentication stays on", async () => {
    using held = holdChecks();
    const second = await handlers.connect();
    await second.loginAs(admin);
    const other = second.request("prepare2FA", admin.password);
    await Bun.sleep(20);
    const off = client.request("setSettings", { disableAuth: true }, admin.password);
    await Bun.sleep(20);
    await client.request("logout");
    held.end();
    expect(await off).toEqual({ ok: false, msg: "You are not logged in." });
    expect(await other).toMatchObject({ ok: true });
    expect(await stored()).toBeNull();
});

const attempts: Array<[string, (password: string) => ReturnType<Client["request"]>]> = [
    ["turning authentication off", (password) => client.request("setSettings", { disableAuth: true }, password)],
    ["a password change", (currentPassword) => client.request("changePassword", { currentPassword, newPassword })],
];

test.each(attempts)("%s has the limit of attempts of the account", async (_name, send) => {
    using verify = spyOn(passwordHash, "verify");
    const wrong = Array.from({ length: 30 }, () => client.request("prepare2FA", "wrong"));
    await Promise.all(wrong);
    const checks = verify.mock.calls.length;
    expect(await send(admin.password)).toMatchObject(tooMany);
    expect(verify.mock.calls).toHaveLength(checks);
    // Saves that need no password go on.
    expect(await client.request("setSettings", { disableAuth: false }, "")).toEqual(saved);
});

test.each(attempts)("%s counts a wrong password, and a correct one ends the penalty", async (_name, send) => {
    const verify = spyOn(passwordHash, "verify").mockResolvedValue(false);
    const answers = await Promise.all(Array.from({ length: 35 }, () => send("wrong")));
    expect(answers.filter(({ msg }) => msg === tooMany.msg).length).toBeGreaterThanOrEqual(4);

    await handlers.repositories.runPromise(AuthLimits.use((limits) => limits.forgetAccount(admin.id)));
    for (const _ of Array.from({ length: 20 })) {
        await send("wrong");
    }
    verify.mockRestore();
    expect(await send(admin.password)).toMatchObject({ ok: true });
    using _wrongAgain = spyOn(passwordHash, "verify").mockResolvedValue(false);
    const later = await Promise.all(Array.from({ length: 25 }, () => client.request("prepare2FA", "wrong")));
    expect(later.filter(({ msg }) => msg === tooMany.msg)).toEqual([]);
});
