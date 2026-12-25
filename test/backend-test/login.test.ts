import * as Effect from "effect/Effect";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import passwordHash from "@/server/password-hash";
import { SessionRepository } from "@/server/repositories/sessions";
import { toSqliteError } from "@/server/services/sqlite";

const { admin, other } = accounts;
const refused = { ok: false, msg: "authIncorrectCreds", msgi18n: true };
const tooMany = { ok: false, msg: "Too frequently, try again later." };

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
let verify: ReturnType<typeof spyOn<typeof passwordHash, "verify">>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    await handlers.store.exec("UPDATE user SET active = 0 WHERE id = ?", [other.id]);
    await handlers.store.exec("INSERT INTO user (username, active) VALUES ('empty', 1)");
    verify = spyOn(passwordHash, "verify");
});

afterEach(async () => {
    verify.mockRestore();
    await handlers.dispose();
});

const login = (username: string, password: string) => client.request("login", { username, password });

const refusals: Array<[string, string, string]> = [
    ["a wrong password", admin.username, "wrong"],
    ["an unknown name", "nobody", admin.password],
    ["an inactive account", other.username, other.password],
    ["an account without a password", "empty", "wrong"],
];

test.each(refusals)("%s gets the same answer after one check of the password", async (_case, username, password) => {
    expect(await login(username, password)).toEqual(refused);
    expect(verify.mock.calls).toEqual([[password, expect.stringMatching(/^\$argon2id\$/)]]);
    expect(client.socket.userID).toBeNull();
});

test.each(refusals)("%s counts as an attempt, and nothing is checked after the limit", async (_case, username) => {
    verify.mockImplementation(async () => false);
    for (let attempt = 0; attempt < 20; attempt++) {
        expect(await login(username, "wrong")).toEqual(refused);
    }
    expect(verify).toHaveBeenCalledTimes(20);
    expect(await login(username, "wrong")).toEqual(tooMany);
    expect(verify).toHaveBeenCalledTimes(20);
});

test("the placeholder logs nobody in, whatever the check says", async () => {
    verify.mockImplementation(async () => true);
    expect(await login("nobody", "wrong")).toEqual(refused);
    expect(await login("empty", "wrong")).toEqual(refused);
    expect(client.socket.userID).toBeNull();
});

test("a correct password logs in after one check", async () => {
    expect(await login(admin.username, admin.password)).toMatchObject({ ok: true });
    expect(verify).toHaveBeenCalledTimes(1);
});

const attempt = ({ request }: Client, password: string) => request("login", { username: "nobody", password });

/** Checks of passwords that end when the test says so. */
function holdChecks() {
    const checks: Array<{ password: string; end: (isMatch: boolean) => void }> = [];
    verify.mockImplementation((password) => {
        const { promise, resolve } = Promise.withResolvers<boolean>();
        checks.push({ password, end: resolve });
        return promise;
    });
    return { checked: () => checks.map(({ password }) => password), end: (index: number) => checks[index]?.end(false) };
}

test("at most two passwords are checked at once", async () => {
    const { checked, end } = holdChecks();
    const logins = [login("nobody", "1"), login(admin.username, "2"), login("somebody", "3")];
    await Bun.sleep(50);
    expect(checked()).toEqual(["1", "2"]);
    end(0);
    expect(await logins[0]).toEqual(refused);
    await Bun.sleep(50);
    expect(checked()).toEqual(["1", "2", "3"]);
    end(1);
    end(2);
    expect(await Promise.all(logins)).toEqual([refused, refused, refused]);
});

test("a client that leaves gives up its place in the queue at once, but a check that runs keeps its own", async () => {
    const { checked, end } = holdChecks();
    const [running, waiting] = [await handlers.connect(), await handlers.connect()];
    const first = attempt(running, "1");
    const second = login("nobody", "2");
    const third = attempt(waiting, "3");
    const fourth = login("nobody", "4");
    await Bun.sleep(50);
    waiting.close();
    // Both checks still run, so only the end of the wait can answer this.
    await third;
    running.close();
    await Bun.sleep(50);
    expect(checked()).toEqual(["1", "2"]);

    end(0);
    await first;
    await Bun.sleep(50);
    expect(checked()).toEqual(["1", "2", "4"]);
    end(1);
    end(2);
    expect(await Promise.all([second, fourth])).toEqual([refused, refused]);

    await attempt(running, "5");
    expect(checked()).toHaveLength(3);
});

test("a flood of logins blocks no session, and the login works again seconds after it stops", async () => {
    const session = await handlers.connect();
    const token = (await session.request("login", admin)).token;
    const { checked, end } = holdChecks();
    // The first two take the places, and the rest wait or are refused.
    const flood = Array.from({ length: 40 }, () => login(admin.username, "wrong"));
    await Bun.sleep(50);
    expect(checked()).toHaveLength(2);
    expect(await session.request("twoFAStatus")).toMatchObject({ ok: true });
    expect(await (await handlers.connect()).request("loginByToken", token)).toEqual({ ok: true });

    const settings = session.request("setSettings", { disableAuth: true }, "not the password");
    await Bun.sleep(50);
    expect(checked()).toEqual(["wrong", "wrong", "not the password"]);
    end(2);
    expect(await settings).toEqual({ ok: false, msg: "Incorrect current password" });

    verify.mockRestore();
    end(0);
    end(1);
    const answers = await Promise.all(flood);
    expect(answers.filter(({ msg }) => msg === tooMany.msg)).toHaveLength(20);
    const stopped = performance.now();
    let answer = await login(admin.username, admin.password);
    while (!answer.ok && performance.now() - stopped < 10_000) {
        await Bun.sleep(100);
        answer = await login(admin.username, admin.password);
    }
    expect(answer).toMatchObject({ ok: true });
    expect(performance.now() - stopped).toBeLessThan(6000);
});

const failures: Array<[string, () => Promise<{ mockRestore(): void }>]> = [
    [
        "reading the session",
        async () => {
            const sessions = await handlers.repositories.runPromise(SessionRepository);
            return spyOn(sessions, "has").mockReturnValue(Effect.fail(toSqliteError(new Error("database is locked"))));
        },
    ],
    [
        "sending the monitors",
        async () => spyOn(handlers.server, "sendMonitorList").mockRejectedValue(new Error("database is locked")),
    ],
    [
        "reading the address",
        async () => spyOn(handlers.server, "getClientIP").mockRejectedValue(new Error("database is locked")),
    ],
];

test.each(failures)("a failure while %s does not refuse the token, but closes the connection", async (_name, fail) => {
    const { token } = await client.request("login", admin);
    const failing = await handlers.connect();
    const failure = await fail();
    try {
        expect(await failing.request("loginByToken", token)).not.toHaveProperty("msg");
        expect(failing.socket.connected).toBe(false);
    } finally {
        failure.mockRestore();
    }
    // The browser connects again with the same token.
    const next = await handlers.connect();
    expect(await next.request("loginByToken", token)).toEqual({ ok: true });
    expect(await next.request("loginByToken", `${token}x`)).toMatchObject({ ok: false, msg: "authInvalidToken" });
    expect(next.socket.connected).toBe(true);
});
