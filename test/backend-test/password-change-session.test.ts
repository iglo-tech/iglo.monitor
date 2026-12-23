import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import User from "@/server/model/user";
import passwordHash from "@/server/password-hash";
import {
    accounts,
    createSocketHandlers,
    duringPasswordCheck,
    interruptions,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

const { admin, other } = accounts;
const change = { currentPassword: admin.password, newPassword: "another correct horse battery staple" };

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
let otherTab: Client;

const storedPassword = () => handlers.store.getCell("SELECT password FROM user WHERE id = ?", [admin.id]);
const sessionsOf = ({ id }: { id: number }) =>
    handlers.store.getCol("SELECT key FROM setting WHERE key LIKE 'session:%' AND value = ?", [String(id)]);

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    otherTab = await handlers.connect();
    const { token } = await client.request("login", { username: admin.username, password: admin.password });
    expect(await otherTab.request("loginByToken", token)).toEqual({ ok: true });
});

afterEach(() => handlers.dispose());

test("a password change gives the client one new session and ends the others", async () => {
    const second = await handlers.connect();
    expect(await second.loginAs(admin)).toEqual({ ok: true });

    const reply = await client.request("changePassword", change);
    expect(reply).toMatchObject({ ok: true, token: expect.any(String) });
    expect(await sessionsOf(admin)).toEqual([`session:${client.socket.sessionID}`]);
    const next = await handlers.connect();
    expect(await next.request("loginByToken", reply.token)).toEqual({ ok: true });
});

const endings: typeof interruptions = [
    ...interruptions,
    ["a logout in another tab with the same session", () => otherTab.request("logout")],
];

describe.each(endings)("after %s", (_name, interrupt) => {
    test("during the check of the current password, nothing changes", async () => {
        const before = await storedPassword();
        const check = duringPasswordCheck(() => interrupt(client));
        try {
            expect(await client.request("changePassword", change)).toMatchObject({
                ok: false,
                msg: "You are not logged in.",
            });
            expect(check).toHaveBeenCalledTimes(1);
        } finally {
            check.mockRestore();
        }
        expect(await storedPassword()).toEqual(before);
    });

    /** The steps after the check. The password is changed in any case. */
    const steps = {
        "while the new password is hashed": () => {
            const { generate } = passwordHash;
            return spyOn(passwordHash, "generate").mockImplementationOnce(async (plain) => {
                const hash = await generate(plain);
                await interrupt(client);
                return hash;
            });
        },
        "while the new session is stored": () => {
            const { createSession } = User;
            return spyOn(User, "createSession").mockImplementationOnce(async (...args) => {
                const session = await createSession(...args);
                await interrupt(client);
                return session;
            });
        },
    };

    test.each(Object.entries(steps))("%s, the client gets no new login", async (_step, spyOnStep) => {
        const before = await storedPassword();
        const step = spyOnStep();
        try {
            const reply = await client.request("changePassword", change);
            expect(reply).toEqual({ ok: true, msg: "successAuthChangePassword", msgi18n: true });
        } finally {
            step.mockRestore();
        }
        expect(await storedPassword()).not.toEqual(before);
        expect(await sessionsOf(admin)).toEqual([]);
        const { userID, sessionID } = client.socket;
        expect(await sessionsOf(other)).toEqual(userID === other.id ? [`session:${sessionID}`] : []);
    });
});

test("a client that closes its connection meanwhile still changes the password, without a new session", async () => {
    const before = await storedPassword();
    const check = duringPasswordCheck(async () => {
        client.close();
        return {};
    });
    try {
        await client.request("changePassword", change);
    } finally {
        check.mockRestore();
    }
    expect(await storedPassword()).not.toEqual(before);
    expect(await sessionsOf(admin)).toEqual([]);
});
