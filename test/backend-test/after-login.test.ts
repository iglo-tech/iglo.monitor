import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { ApiKeyRepository } from "@/server/repositories/api-keys";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { NotificationRepository } from "@/server/repositories/notifications";
import { ProxyRepository } from "@/server/repositories/proxies";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import { Maintenances } from "@/server/services/maintenances";
import { toSqliteError } from "@/server/services/sqlite";

const { admin } = accounts;
const lists = [
    "monitorList",
    "info",
    "maintenanceList",
    "notificationList",
    "proxyList",
    "dockerHostList",
    "apiKeyList",
    "remoteBrowserList",
    "monitorTypeList",
];

const unreadable = toSqliteError(new Error("unreadable"));

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    client = await handlers.connect();
    for (const id of [1, 2]) {
        await handlers.store.exec("INSERT INTO monitor (id, name, user_id, active) VALUES (?, ?, ?, 0)", [
            id,
            `monitor ${id}`,
            admin.id,
        ]);
    }
});

afterEach(async () => {
    await handlers.dispose();
});

const decodeFrame = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ event: Schema.optional(Schema.String), args: Schema.Array(Schema.Unknown) }))
);
const events = () =>
    client.received
        .map((message) => decodeFrame(message))
        .flatMap(({ event, args }) => (event === undefined ? [] : [{ event, args }]));
const names = () => events().map(({ event }) => event);
const monitorsWithHeartbeats = () =>
    events()
        .filter(({ event }) => event === "heartbeatList")
        .map(({ args }) => args[0]);

const login = () => client.request("login", { username: admin.username, password: admin.password });

test("a login sends the monitors first, then every other list, the heartbeats and the question for the timezone", async () => {
    expect(await login()).toMatchObject({ ok: true });

    const sent = names();
    expect(sent[0]).toBe("monitorList");
    expect(new Set(sent.slice(0, lists.length))).toEqual(new Set(lists));
    expect(sent.slice(lists.length)).toEqual(["heartbeatList", "heartbeatList", "initServerTimezone"]);
    expect(new Set(monitorsWithHeartbeats())).toEqual(new Set(["1", "2"]));
});

const asReader = (repository: { list: unknown }) => Effect.succeed(repository);

test.each([
    ["proxyList", ProxyRepository.use(asReader)],
    ["dockerHostList", DockerHostRepository.use(asReader)],
    ["apiKeyList", ApiKeyRepository.use(asReader)],
    ["remoteBrowserList", RemoteBrowserRepository.use(asReader)],
    ["notificationList", NotificationRepository.use(asReader)],
    ["maintenanceList", Maintenances.use(asReader)],
] as const)("the login goes on without the %s if it cannot be read", async (missing, reader) => {
    const service = await handlers.repositories.runPromise(reader);
    const { list } = service;
    service.list = () => Effect.fail(unreadable);
    try {
        expect(await login()).toMatchObject({ ok: true });
    } finally {
        service.list = list;
    }

    const sent = names();
    expect(sent).not.toContain(missing);
    expect(sent).toEqual(expect.arrayContaining(lists.filter((name) => name !== missing)));
    expect(monitorsWithHeartbeats()).toHaveLength(2);
});

test("the other monitors are still sent if one fails, and the connection of a login by token is closed", async () => {
    const beats = await handlers.repositories.runPromise(HeartbeatRepository);
    const { list } = beats;
    const spy = spyOn(beats, "list").mockImplementation((monitorID, length) =>
        String(monitorID) === "1" ? Effect.fail(unreadable) : list(monitorID, length)
    );
    try {
        expect(await client.loginAs(admin)).toEqual({ ok: false });
    } finally {
        spy.mockRestore();
    }

    expect(monitorsWithHeartbeats()).toEqual(["2"]);
    expect(client.socket.connected).toBeFalse();
});

test("a client that logs out while its lists are sent gets nothing more of the account", async () => {
    const maintenances = await handlers.repositories.runPromise(Maintenances);
    const spy = spyOn(maintenances, "list").mockImplementationOnce(() =>
        Effect.promise(async () => {
            await client.request("logout");
            return {};
        })
    );
    try {
        await login();
    } finally {
        spy.mockRestore();
    }

    expect(client.socket.userID).toBeNull();
    expect(names()).not.toContain("heartbeatList");
    expect(names()).not.toContain("initServerTimezone");
});

test("a client that logs out while its heartbeats are read does not get them", async () => {
    const beats = await handlers.repositories.runPromise(HeartbeatRepository);
    const { list } = beats;
    const spy = spyOn(beats, "list").mockImplementation((monitorID, length) =>
        Effect.tap(list(monitorID, length), () => Effect.promise(() => client.request("logout")))
    );
    try {
        await login();
        expect(spy).toHaveBeenCalled();
    } finally {
        spy.mockRestore();
    }

    expect(client.socket.userID).toBeNull();
    expect(names()).not.toContain("heartbeatList");
});

test("a login to another account leaves the first one with everything that belongs to it", async () => {
    await login();
    client.socket.pendingTwoFASecret = "secret of the first account";
    expect(await client.loginAs(accounts.other)).toEqual({ ok: true });

    expect(client.socket.rooms).toEqual(new Set([client.socket.id, accounts.other.id]));
    expect(client.socket.pendingTwoFASecret).toBeNull();
});

test("an automatic login joins the account before anything is awaited", async () => {
    const other = await handlers.connect();
    const automatic = other.logInAutomatically({ id: admin.id });

    expect(other.socket.userID).toBe(admin.id);
    expect(other.socket.rooms.has(admin.id)).toBeTrue();
    await automatic;
});
