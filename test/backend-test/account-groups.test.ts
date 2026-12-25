import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { createSession } from "@/server/auth";
import { AccountRepository } from "@/server/repositories/accounts";
import { MonitorRepository } from "@/server/repositories/monitors";
import { createCloudflaredRuntime } from "@/server/socket-handlers/cloudflared-socket-handler";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

const { admin, other } = accounts;
const marker = "admin-only";
const newPassword = "another correct horse battery staple";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

const hasMarker = ({ received }: Client) => received.some((message) => message.includes(marker));

const login = async (client: Client, account: { id: number }) =>
    expect(await client.loginAs(account)).toEqual({ ok: true });

/** Messages that the client gets for the admin's account, from a clean start until `action` is done. */
async function receivedDuring(client: Client, action: () => Promise<void>) {
    client.received.length = 0;
    await action();
    return client.received.filter((message) => message.includes(marker));
}

/** Sends an update to every client of the admin. */
async function saveNotification(client: Client) {
    const notification = { name: marker, type: "webhook" };
    expect(await client.request("addNotification", notification, null)).toMatchObject({ ok: true });
}

beforeEach(async () => {
    handlers = await createSocketHandlers();
    await handlers.store.exec(
        "INSERT INTO monitor (id, name, user_id, type, interval, active) VALUES (1, ?, ?, 'manual', 60, 1)",
        [marker, admin.id]
    );
});

afterEach(() => handlers.dispose());

const routes: Array<[string, (client: Client) => Promise<{ ok?: boolean }>]> = [
    ["a token", (client) => client.loginAs(other)],
    ["a password", (client) => client.request("login", { username: other.username, password: other.password })],
];

describe.each(routes)("a client that logs in to another account with %s", (_name, switchAccount) => {
    let client: Client;
    let owner: Client;

    beforeEach(async () => {
        client = await handlers.connect();
        owner = await handlers.connect();
        await login(client, admin);
        await login(owner, admin);
        expect(await switchAccount(client)).toMatchObject({ ok: true });
    });

    test("gets no more updates of the first account", async () => {
        expect(await receivedDuring(client, () => saveNotification(owner))).toEqual([]);
        expect([...client.socket.rooms]).toEqual([client.socket.id, other.id]);
    });

    test("gets none after a logout", async () => {
        await client.request("logout");
        expect(await receivedDuring(client, () => saveNotification(owner))).toEqual([]);
        expect([...client.socket.rooms]).toEqual([client.socket.id]);
    });

    test("gets none after the first account changed its password", async () => {
        const change = { currentPassword: admin.password, newPassword };
        expect(await owner.request("changePassword", change)).toMatchObject({ ok: true });
        expect(await receivedDuring(client, () => saveNotification(owner))).toEqual([]);
    });
});

test("lists that are still being prepared go only to the account they belong to", async () => {
    const client = await handlers.connect();
    const owner = await handlers.connect();
    const bystander = await handlers.connect();
    await login(owner, admin);
    await login(bystander, other);

    const repository = await handlers.repositories.runPromise(MonitorRepository);
    const { ofOwner } = repository;
    const read = spyOn(repository, "ofOwner").mockImplementationOnce((userID, monitorIDs) =>
        Effect.tap(ofOwner(userID, monitorIDs), () =>
            Effect.promise(async () => {
                await login(client, other);
                client.received.length = 0;
                bystander.received.length = 0;
                owner.received.length = 0;
            })
        )
    );
    await login(client, admin);

    expect(read).toHaveBeenCalled();
    expect(client.socket.userID).toBe(other.id);
    expect({ client: hasMarker(client), bystander: hasMarker(bystander), owner: hasMarker(owner) }).toEqual({
        client: false,
        bystander: false,
        owner: true,
    });
    expect(client.received.some((message) => message.includes('"heartbeatList"'))).toBe(false);
});

test("a logout leaves every group and ends a 2FA setup", async () => {
    const client = await handlers.connect();
    await login(client, admin);
    client.socket.join("cloudflared");
    expect(await client.request("prepare2FA", admin.password)).toMatchObject({ ok: true });
    await client.request("logout");
    expect([...client.socket.rooms]).toEqual([client.socket.id]);
    expect(client.socket.pendingTwoFASecret).toBeNull();
});

test("a login to another account ends a 2FA setup", async () => {
    const client = await handlers.connect();
    await login(client, admin);
    expect(await client.request("prepare2FA", admin.password)).toMatchObject({ ok: true });
    await login(client, other);
    expect(client.socket.pendingTwoFASecret).toBeNull();
});

test("all clients of one account get its updates, also after logging in to it again", async () => {
    const first = await handlers.connect();
    const second = await handlers.connect();
    const third = await handlers.connect();
    for (const client of [first, second, third, second]) {
        await login(client, admin);
    }
    for (const client of [first, second, third]) {
        expect(await receivedDuring(client, () => saveNotification(first))).toHaveLength(1);
    }
    await third.request("logout");
    expect(await receivedDuring(second, () => saveNotification(first))).toHaveLength(1);
});

test("a logout while the tunnel is loaded does not join its group", async () => {
    const client = await handlers.connect();
    await login(client, admin);
    const load = mock(async () => {
        await client.request("logout");
        return { CloudflaredTunnel: class {} };
    });
    createCloudflaredRuntime(handlers.realtime, handlers.settings, load).socketHandler(
        client.socket,
        handlers.repositories
    );
    await Effect.runPromise(client.socket.dispatch("cloudflared_join", []));
    expect(load).toHaveBeenCalled();
    expect([...client.socket.rooms]).toEqual([client.socket.id]);
});

test.each(["login", "loginByToken"])("a connection that closes during %s is cleaned up", async (event) => {
    const client = await handlers.connect();
    const user = await handlers.repositories.runPromise(AccountRepository.use(({ find }) => find(admin.id)));
    if (!user) {
        throw new Error("There is no account");
    }
    const { token } = await handlers.repositories.runPromise(createSession(user, "test-secret"));
    const login = client.request(event, event === "login" ? admin : token);
    client.close();
    // A login with a password ends when its client is gone, and nobody reads the answer.
    expect(await login).toMatchObject({ ok: event === "loginByToken" });
    expect([...handlers.realtime.rooms.keys()]).toEqual([]);
    expect(handlers.realtime.sockets.sockets.size).toBe(0);
});
