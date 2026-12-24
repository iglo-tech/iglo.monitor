import { defaultAppConfig } from "@/../test/app-config";
import { dataPathsIn } from "@/server/services/data-directory";
import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { createVersionChecker } from "@/server/check-version";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import { Settings } from "@/server/settings";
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

test("turning authentication on disconnects the account's other clients, even if the socket logs out meanwhile", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-settings-socket-"));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    cleanups.push(() => store.close());
    const settings = new Settings(store);
    cleanups.push(() => settings.stopCacheCleaner());
    await store.exec("INSERT INTO setting (key, value, type) VALUES ('disableAuth', 'true', 'general')");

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

    // Do the work of a logout while the handler waits for the stored setting, so that the order is always the same.
    const read = spyOn(store, "getCell").mockImplementationOnce((sql, params) => {
        self.userID = null;
        return store.getCell(sql, params);
    });
    cleanups.push(() => read.mockRestore());

    const reply = message(clients[0]);
    const data = { disableAuth: false, chromeExecutable: null, nscd: null };
    clients[0].send(JSON.stringify({ type: "event", event: "setSettings", args: [data, ""], id: "1" }));
    expect(JSON.parse(await reply)).toMatchObject({ type: "reply", args: [{ ok: true }] });
    expect(read).toHaveBeenCalled();
    const counts = disconnects.map(({ mock }) => mock.calls.length);
    expect(Object.fromEntries(Object.keys(userIDs).map((name, index) => [name, counts[index]]))).toEqual({
        self: 0,
        sameAccount: 1,
        otherAccount: 0,
        loggedOut: 0,
    });
});
