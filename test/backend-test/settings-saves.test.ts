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
    const verify = spyOn(passwordHash, "verify").mockReturnValue(Effect.promise(() => check.promise));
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
    ["the setup of two-factor authentication", (password) => client.request("prepare2FA", password)],
];

const countRefused = (answers: Array<{ msg?: unknown }>) => answers.filter(({ msg }) => msg === tooMany.msg).length;
const sendWrong = (send: (password: string) => ReturnType<Client["request"]>, count: number) =>
    Promise.all(Array.from({ length: count }, () => send("wrong")));

test.each(attempts)("%s has a limit of attempts", async (_name, send) => {
    using verify = spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(false));
    expect(countRefused(await sendWrong(send, 30))).toBe(0);
    expect(await send(admin.password)).toMatchObject(tooMany);
    expect(verify).toHaveBeenCalledTimes(30);
    // Saves that need no password go on.
    expect(await client.request("setSettings", { disableAuth: false }, "")).toEqual(saved);
});

test.each(attempts)("a correct password ends the penalty of %s", async (_name, send) => {
    const verify = spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(false));
    await sendWrong(send, 25);
    verify.mockRestore();
    expect(await send(admin.password)).toMatchObject({ ok: true });
    using _wrongAgain = spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(false));
    expect(countRefused(await sendWrong(attempts[1][1], 25))).toBe(0);
});

test("the settings of an account have their own limit", async () => {
    await handlers.store.exec("UPDATE user SET twofa_status = 1, twofa_secret = 'secret' WHERE id = ?", [admin.id]);
    const stranger = await handlers.connect();
    const verify = spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(true));
    let requests = 0;
    using _address = spyOn(handlers.server, "getClientIP").mockImplementation(async () => `198.51.100.${++requests}`);
    for (const _ of Array.from({ length: 31 })) {
        await stranger.request("login", { username: admin.username, password: "any", token: "wrong" });
    }
    const last = await stranger.request("login", { username: admin.username, password: "any", token: "wrong" });
    expect(last).toEqual(tooMany);
    verify.mockRestore();
    expect(await client.request("disable2FA", admin.password)).toMatchObject({ ok: true });
    expect(await attempts[1][1](admin.password)).toMatchObject({ ok: true });
});

test("wrong passwords of one session do not block another one", async () => {
    const second = await handlers.connect();
    await second.loginAs(admin);
    const verify = spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(false));
    const answers = await sendWrong(
        (currentPassword) => second.request("changePassword", { currentPassword, newPassword }),
        40
    );
    expect(countRefused(answers)).toBe(10);
    verify.mockRestore();
    expect(await attempts[1][1](admin.password)).toMatchObject({ ok: true });
});

test("a time zone that is no text is refused, and nothing is stored", async () => {
    const data = { serverTimezone: { toString: 1 }, primaryBaseURL: "https://refused.example" };
    expect(await client.request("setSettings", data, "")).toEqual({ ok: false, msg: "Invalid timezone" });
    expect(await handlers.store.getCell("SELECT value FROM setting WHERE key = 'primaryBaseURL'")).toBeNull();
});

test.each(endings)("a save that waits is not stored after %s", async (_name, interrupt) => {
    const second = await handlers.connect();
    await second.loginAs(admin);
    using held = holdChecks();
    const first = second.request("setSettings", { disableAuth: true }, admin.password);
    await Bun.sleep(20);
    const waiting = client.request("setSettings", { primaryBaseURL: "https://late.example" }, "");
    await Bun.sleep(20);
    await interrupt(client);
    held.end();
    expect(await first).toEqual(saved);
    expect(await waiting).toEqual({ ok: false, msg: "You are not logged in." });
    expect(await handlers.store.getCell("SELECT value FROM setting WHERE key = 'primaryBaseURL'")).toBeNull();
});

test("a save that waits is stored although its client loses the connection", async () => {
    const second = await handlers.connect();
    await second.loginAs(admin);
    using held = holdChecks();
    const first = second.request("setSettings", { disableAuth: true }, admin.password);
    await Bun.sleep(20);
    const waiting = client.request("setSettings", { primaryBaseURL: "https://late.example" }, "");
    await Bun.sleep(20);
    client.close();
    held.end();
    expect(await Promise.all([first, waiting])).toEqual([saved, saved]);
});

test("a save of an automatic login is not stored after another client has turned authentication on", async () => {
    await handlers.settings.set("disableAuth", true);
    const visitor = await handlers.connect();
    visitor.socket.userID = admin.id;
    const on = client.request("setSettings", { disableAuth: false }, "");
    const late = visitor.request("setSettings", { primaryBaseURL: "https://late.example" }, "");
    visitor.close();
    expect(await on).toEqual(saved);
    expect(await late).toEqual({ ok: false, msg: "You are not logged in." });
});

test("a save of an automatic login that begins after authentication was turned on is not stored", async () => {
    await handlers.settings.set("disableAuth", true, "general");
    const visitor = await handlers.connect();
    visitor.socket.userID = admin.id;
    expect(await client.request("setSettings", { disableAuth: false }, "")).toEqual(saved);
    visitor.close();
    visitor.socket.userID = admin.id;
    const late = await visitor.request("setSettings", { primaryBaseURL: "https://late.example" }, "");
    expect(late).toEqual({ ok: false, msg: "You are not logged in." });
    expect(await handlers.store.getCell("SELECT value FROM setting WHERE key = 'primaryBaseURL'")).toBeNull();
});

test("a browser that does not end holds up no later save, and an older save never wins", async () => {
    const reset = Promise.withResolvers<void>();
    using _type = spyOn(handlers.server, "getLoadedMonitorType").mockReturnValue(
        Object.assign(Object.create(null), { resetChrome: () => reset.promise })
    );
    const hanging = client.request(
        "setSettings",
        { disableAuth: true, chromeExecutable: "/another/chrome" },
        admin.password
    );
    expect(await client.request("setSettings", { disableAuth: false }, "")).toEqual(saved);
    expect(await stored()).toBe("false");
    reset.resolve();
    expect(await hanging).toEqual(saved);
    expect(await stored()).toBe("false");
});

/** The commands for the system service nscd that a server would run. */
function recordService(start: () => Promise<void> = async () => {}) {
    const commands: Array<string> = [];
    const starts = spyOn(handlers.server, "startNSCDServices").mockImplementation(async () => {
        commands.push("start");
        await start();
    });
    const stops = spyOn(handlers.server, "stopNSCDServices").mockImplementation(async () => {
        commands.push("stop");
    });
    return {
        commands,
        [Symbol.dispose]: () => {
            starts.mockRestore();
            stops.mockRestore();
        },
    };
}

test("an older save that waits for the browser does not turn nscd on again", async () => {
    await handlers.settings.set("nscd", false, "general");
    using service = recordService();
    const reset = Promise.withResolvers<void>();
    using _type = spyOn(handlers.server, "getLoadedMonitorType").mockReturnValue(
        Object.assign(Object.create(null), { resetChrome: () => reset.promise })
    );
    const older = client.request("setSettings", { chromeExecutable: "/another/chrome", nscd: true }, "");
    expect(await client.request("setSettings", { nscd: false }, "")).toEqual(saved);
    expect(service.commands).toEqual(["stop"]);
    reset.resolve();
    expect(await older).toEqual(saved);
    expect(service.commands).not.toContain("start");
});

test("a slow start of nscd ends before a later save stops it, and holds up no other save", async () => {
    await handlers.settings.set("nscd", false, "general");
    const start = Promise.withResolvers<void>();
    using service = recordService(() => start.promise);
    const on = client.request("setSettings", { nscd: true }, "");
    const deadline = performance.now() + 5000;
    while (service.commands.length === 0 && performance.now() < deadline) {
        await Bun.sleep(5);
    }
    const off = client.request("setSettings", { nscd: false }, "");
    expect(await client.request("setSettings", { primaryBaseURL: "https://other.example" }, "")).toEqual(saved);
    expect(service.commands).toEqual(["start"]);
    start.resolve();
    expect(await Promise.all([on, off])).toEqual([saved, saved]);
    expect(service.commands).toEqual(["start", "stop"]);
});

test("authentication stays on if the client logs out at the moment of the store", async () => {
    let logouts = 0;
    const change = spyOn(handlers.store, "transact").mockImplementationOnce((body, signal) => {
        logouts++;
        client.socket.userID = null;
        change.mockRestore();
        return handlers.store.transact(body, signal);
    });
    const answer = await client.request("setSettings", { disableAuth: true }, admin.password);
    expect(logouts).toBe(1);
    expect(answer).toEqual({ ok: false, msg: "You are not logged in." });
    expect(await stored()).toBeNull();
});
