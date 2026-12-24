import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    accounts,
    createSocketHandlers,
    duringPasswordCheck,
    interruptions,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { totp } from "@/../test/integration-test/auth-security/harness";

const { admin, other } = accounts;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
let otherTab: Client;

const enable = (id: number) =>
    handlers.store.exec("UPDATE user SET twofa_status = 1, twofa_secret = ? WHERE id = ?", [`secret ${id}`, id]);
const stored = () =>
    handlers.store.getAll("SELECT id, twofa_status, twofa_secret, twofa_last_token FROM user ORDER BY id");

async function prepare() {
    const { uri } = await client.request("prepare2FA", admin.password);
    return totp(uri);
}

/** Each event with the arguments of a request that succeeds, after the steps that it needs. */
const events: Array<[string, () => Promise<Array<unknown>>]> = [
    [
        "disable2FA",
        async () => {
            await enable(admin.id);
            await enable(other.id);
            return [admin.password];
        },
    ],
    ["prepare2FA", async () => [admin.password]],
    ["verifyToken", async () => [await prepare(), admin.password]],
    [
        "save2FA",
        async () => {
            const token = await prepare();
            expect(await client.request("verifyToken", token, admin.password)).toEqual({ ok: true, valid: true });
            return [admin.password];
        },
    ],
];

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    otherTab = await handlers.connect();
    const { token } = await client.request("login", { username: admin.username, password: admin.password });
    expect(await otherTab.request("loginByToken", token)).toEqual({ ok: true });
});

afterEach(() => handlers.dispose());

const endings: typeof interruptions = [
    ...interruptions,
    ["a logout in another tab with the same session", () => otherTab.request("logout")],
];

describe.each(events)("%s", (event, prepareArguments) => {
    test("works for the account that sent it", async () => {
        const args = await prepareArguments();
        expect(await client.request(event, ...args)).toMatchObject({ ok: true });
    });

    test.each(endings)("changes nothing after %s during the password check", async (_name, interrupt) => {
        const args = await prepareArguments();
        const before = await stored();
        const check = duringPasswordCheck(() => interrupt(client));
        try {
            expect(await client.request(event, ...args)).toEqual({ ok: false, msg: "You are not logged in." });
            expect(check).toHaveBeenCalledTimes(1);
        } finally {
            check.mockRestore();
        }
        expect(await stored()).toEqual(before);
    });
});

test.each([
    ["disabled", "UPDATE user SET active = 0 WHERE id = ?"],
    ["deleted", "DELETE FROM user WHERE id = ?"],
])("the 2FA status of a %s account is not shown", async (_name, change) => {
    await handlers.store.exec(change, [admin.id]);
    expect(await client.request("twoFAStatus")).toEqual({ ok: false, msg: "You are not logged in." });
});

/** Runs `action` once, while the handler waits for its first write. */
function beforeWrite(action: () => Promise<void>) {
    const { store } = handlers;
    return spyOn(store, "transact").mockImplementationOnce(async (body, signal) => {
        await action();
        return store.transact(body, signal);
    });
}

test("a token is not accepted after a login to another account while it is stored", async () => {
    const token = await prepare();
    const write = beforeWrite(async () => {
        await client.loginAs(other);
    });
    expect(await client.request("verifyToken", token, admin.password)).toEqual({
        ok: false,
        msg: "You are not logged in.",
    });
    expect(write).toHaveBeenCalled();
    expect(client.socket.twoFAVerified).toBe(false);
});

test("a setup is refused if another client enables 2FA before the new secret is stored", async () => {
    const write = beforeWrite(async () => {
        await enable(admin.id);
    });
    expect(await client.request("prepare2FA", admin.password)).toEqual({
        ok: false,
        msg: "2faAlreadyEnabled",
        msgi18n: true,
    });
    expect(write).toHaveBeenCalled();
    expect(await stored()).toContainEqual(
        expect.objectContaining({ id: admin.id, twofa_status: 1, twofa_secret: `secret ${admin.id}` })
    );
});

test("a logout while the new secret is stored ends the setup", async () => {
    const write = beforeWrite(async () => {
        await client.request("logout");
    });
    await client.request("prepare2FA", admin.password);
    expect(write).toHaveBeenCalled();
    expect(client.socket.pendingTwoFASecret).toBeNull();
});
