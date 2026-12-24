import { defaultAppConfig } from "@/../test/app-config";
import { dataPathsIn } from "@/server/services/data-directory";
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { createVersionChecker } from "@/server/check-version";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { settingsSocketHandler } from "@/server/socket-handlers/settings-socket-handler";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

type ServerSocket = Parameters<typeof settingsSocketHandler>[0] & {
    emit(event: string): boolean;
    disconnect(): void;
};

/** The parts of the realtime adapter, which has no types yet, that this test uses. */
type Adapter = {
    setConnectionInitializer(initializer: (socket: ServerSocket) => void): void;
    canUpgrade(request: Request, server: unknown): Promise<boolean>;
    open(ws: unknown): Promise<void>;
    message(ws: unknown, message: string | Buffer): Promise<void>;
    close(ws: unknown): void;
};

const cleanups: Array<() => void | Promise<void>> = [];

function message(client: WebSocket) {
    return new Promise<string>((resolve) => {
        client.addEventListener("message", ({ data }) => resolve(String(data)), { once: true });
    });
}

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
});

/** Four clients of a server, of which the first saves whether a login is needed. */
async function save(
    { disableAuth, before }: { disableAuth?: boolean; before: boolean },
    prepare: (parts: {
        directory: string;
        store: SQLiteStore;
        server: IgloMonitorServer;
        self: ServerSocket;
    }) => void | Promise<void>
) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-settings-socket-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    cleanups.push(() => store.close());
    const settings = makeSettings(store);
    cleanups.push(() => settings.dispose());
    const repositories = makeRepositories(store);
    cleanups.push(() => repositories.dispose());
    await store.exec("INSERT INTO setting (key, value, type) VALUES ('disableAuth', ?, 'general')", [String(before)]);

    const server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPathsIn(directory));
    const realtime = new BunRealtimeAdapter(server, settings);
    const io: Adapter = realtime;
    Object.assign(server, { io });
    const sockets: Array<ServerSocket> = [];
    io.setConnectionInitializer((socket) => {
        sockets.push(socket);
        settingsSocketHandler(
            socket,
            store,
            repositories,
            server,
            realtime,
            settings,
            createVersionChecker(settings),
            new NotificationProviderRegistry(settings)
        );
        socket.emit("ready");
    });
    const http = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request, bunServer) => {
            await io.canUpgrade(request, bunServer);
        },
        websocket: {
            open: (ws) => io.open(ws),
            message: (ws, message) => io.message(ws, message),
            close: (ws) => io.close(ws),
        },
    });
    cleanups.push(() => http.stop(true));

    const clients: Array<WebSocket> = [];
    const userIDs = { self: 1, sameAccount: 1, otherAccount: 2, loggedOut: null };
    for (const userID of Object.values(userIDs)) {
        const client = new WebSocket(`ws://127.0.0.1:${http.port}/ws`);
        await message(client);
        clients.push(client);
        sockets[clients.length - 1].userID = userID;
    }
    const [self] = sockets;
    const disconnects = sockets.map((socket) => spyOn(socket, "disconnect"));

    await prepare({ directory, store, server, self });
    const reply = message(clients[0]);
    const data = { disableAuth, chromeExecutable: null, nscd: null };
    clients[0].send(JSON.stringify({ type: "event", event: "setSettings", args: [data, ""], id: "1" }));
    const counts = () => disconnects.map(({ mock }) => mock.calls.length);
    return {
        reply: JSON.parse(await reply),
        disconnected: Object.fromEntries(Object.keys(userIDs).map((name, index) => [name, counts()[index]])),
        stored: await store.getCell("SELECT value FROM setting WHERE key = 'disableAuth'"),
    };
}

const turnAuthenticationOn = (prepare: Parameters<typeof save>[1]) =>
    save({ before: true, disableAuth: false }, prepare);

/** Stores another value right before the save that a test makes. */
function changeBeforeSave(store: SQLiteStore, disableAuth: boolean) {
    const change = spyOn(store, "transact").mockImplementationOnce(async (body, signal) => {
        change.mockRestore();
        await store.exec("UPDATE setting SET value = ? WHERE key = 'disableAuth'", [String(disableAuth)]);
        return store.transact(body, signal);
    });
    cleanups.push(() => change.mockRestore());
}

const accepted = { type: "reply", args: [{ ok: true }] };
const nobody = { self: 0, sameAccount: 0, otherAccount: 0, loggedOut: 0 };

test("turning authentication on disconnects the account's other clients, even if the socket logs out meanwhile", async () => {
    const reads: Array<string> = [];
    const outcome = await turnAuthenticationOn(({ store, self }) => {
        // Do the work of a logout while the handler waits for the stored setting, so that the order is always the same.
        const read = spyOn(store, "getAll").mockImplementationOnce((sql, params) => {
            reads.push(sql);
            self.userID = null;
            read.mockRestore();
            return store.getAll(sql, params);
        });
        cleanups.push(() => read.mockRestore());
    });

    expect(reads).toEqual([expect.stringContaining("FROM setting")]);
    expect(outcome).toMatchObject({ reply: accepted, disconnected: { ...nobody, sameAccount: 1 }, stored: "false" });
});

test("the other clients are disconnected once the change is stored", async () => {
    const storedThen: Array<unknown> = [];
    const order: Array<string> = [];
    await turnAuthenticationOn(({ directory, store, server }) => {
        const other = new Database(path.join(directory, "kuma.db"));
        const reads = spyOn(store, "getAll");
        const changes = spyOn(store, "transact");
        const disconnect = spyOn(server, "disconnectAllSocketClients").mockImplementation(() => {
            storedThen.push(other.query("SELECT value FROM setting WHERE key = 'disableAuth'").get());
        });
        cleanups.push(() => {
            const calls = Object.entries({ reads, changes, disconnect }).flatMap(([name, { mock }]) =>
                mock.invocationCallOrder.map((position) => ({ name, position }))
            );
            calls.sort((a, b) => a.position - b.position);
            order.push(...calls.map(({ name }) => name));
            other.close();
            [reads, changes, disconnect].forEach((spy) => spy.mockRestore());
        });
    });
    await cleanups.pop()?.();

    expect(storedThen).toEqual([{ value: "false" }]);
    expect(order.slice(order.indexOf("changes"), order.indexOf("changes") + 2)).toEqual(["changes", "disconnect"]);
});

test("a refused change disconnects nobody", async () => {
    const outcome = await turnAuthenticationOn(async ({ directory, store }) => {
        await store.exec("PRAGMA busy_timeout = 0");
        const other = new Database(path.join(directory, "kuma.db"));
        cleanups.push(() => other.close());
        other.run("BEGIN IMMEDIATE");
    });

    expect(outcome).toEqual({
        reply: expect.objectContaining({
            args: [{ ok: false, msg: "Another program is using the database. Try again." }],
        }),
        disconnected: nobody,
        stored: "true",
    });
});

test("a stored change is not reported as refused when the other clients cannot be disconnected", async () => {
    const outcome = await turnAuthenticationOn(({ server }) => {
        const disconnect = spyOn(server, "disconnectAllSocketClients").mockImplementation(() => {
            throw new Error("no clients");
        });
        cleanups.push(() => disconnect.mockRestore());
    });

    expect(outcome).toMatchObject({ reply: accepted, disconnected: nobody, stored: "false" });
});

test("turning login off goes by the stored value", async () => {
    const refused = { reply: { type: "reply", args: [{ ok: false }] }, disconnected: nobody, stored: "false" };
    expect(await save({ before: false, disableAuth: true }, () => {})).toMatchObject(refused);
    const outcome = await save({ before: true, disableAuth: true }, ({ store }) => changeBeforeSave(store, false));
    expect(outcome).toMatchObject(refused);
});

test("turning login on goes by the stored value", async () => {
    const outcome = await save({ before: false, disableAuth: false }, ({ store }) => changeBeforeSave(store, true));
    expect(outcome).toMatchObject({
        reply: accepted,
        disconnected: { ...nobody, sameAccount: 1 },
        stored: "false",
    });
});

test("a save that says nothing about the login disconnects nobody", async () => {
    expect(await save({ before: true }, () => {})).toMatchObject({
        reply: accepted,
        disconnected: nobody,
        stored: "true",
    });
});
