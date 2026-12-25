import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import passwordHash from "@/server/password-hash";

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
