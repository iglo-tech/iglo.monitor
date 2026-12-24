import { spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { defaultAppConfig } from "@/../test/app-config";
import { makeRealtime } from "@/../test/realtime";
import type { Connection } from "@/server/bun-websocket-server";
import { createVersionChecker } from "@/server/check-version";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import User from "@/server/model/user";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import passwordHash from "@/server/password-hash";
import { KeyedRateLimiter } from "@/server/rate-limiter";
import { dataPathsIn } from "@/server/services/data-directory";
import { makeSettings } from "@/../test/settings";
import { authSocketHandler, clearTwoFAState } from "@/server/socket-handlers/auth-socket-handler";
import { settingsSocketHandler } from "@/server/socket-handlers/settings-socket-handler";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

type Reply = {
    ok?: boolean;
    tokenRequired?: boolean;
    msg?: string;
    uri?: string;
    valid?: boolean;
    token?: string;
    msgi18n?: boolean;
    maintenanceID?: number;
};

const password = "correct horse battery staple";
export const accounts = {
    admin: { id: 1, username: "admin", password: `${password} admin` },
    other: { id: 2, username: "other", password: `${password} other` },
};

/** The login and settings handlers with a real store and real sockets, but without a network. */
export async function createSocketHandlers() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-socket-handlers-"));
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    for (const { id, username, password: plain } of Object.values(accounts)) {
        const hash = await Bun.password.hash(plain, { algorithm: "argon2id", memoryCost: 256, timeCost: 1 });
        await store.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, ?, 1)", [id, username, hash]);
    }

    const settings = makeSettings(store);
    const jwtSecret = "test-secret";
    const dataPaths = dataPathsIn(directory);
    const connections = await makeRealtime(store);
    const realtime = connections.adapter;
    const server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPaths, () => {}, undefined, realtime);
    Object.assign(server, { jwtSecret });
    const versionChecker = createVersionChecker(settings);
    const heartbeatData = new HeartbeatDataPlane(store);
    const limits = { tokensPerInterval: 100, interval: "minute", fireImmediately: true, errorMessage: "Too many" };
    const limiter = new KeyedRateLimiter(limits);

    realtime.initialize = (socket) => {
        clearTwoFAState(socket);
        authSocketHandler(
            socket,
            store,
            {
                jwtSecret,
                monitorTypeList: {},
                getClientIP: (client) => server.getClientIP(client),
                sendMonitorList: (client) => server.sendMonitorList(client),
                sendMaintenanceList: (client) => server.sendMaintenanceList(client),
            },
            realtime,
            settings,
            versionChecker,
            heartbeatData,
            { needSetup: false, setupInProgress: false },
            limiter,
            limiter
        );
        settingsSocketHandler(
            socket,
            store,
            server,
            realtime,
            settings,
            versionChecker,
            new NotificationProviderRegistry(settings)
        );
    };

    async function connect() {
        const received: Array<string> = [];
        const ws: Connection & { readyState: number } = {
            data: { headers: {}, remoteAddress: "127.0.0.1" },
            readyState: WebSocket.OPEN,
            send: (message) => received.push(String(message)),
            close() {
                ws.readyState = WebSocket.CLOSED;
                realtime.remove(ws);
            },
        };
        await connections.open(ws);
        const { socket } = ws.data;
        if (!socket) {
            throw new Error("The server did not create a socket");
        }

        /** Runs an event with its real handler and resolves to the reply. */
        async function request(event: string, ...args: Array<unknown>) {
            const { promise, resolve } = Promise.withResolvers<Reply>();
            if (socket) {
                await Effect.runPromise(socket.dispatch(event, [...args, resolve]));
            }
            return promise;
        }

        /** Logs in with a stored session, as a browser does with its token. */
        async function loginAs({ id }: { id: number }) {
            const user = await store.findOne("user", " id = ? ", [id]);
            const { token } = await User.createSession(store, user, jwtSecret);
            return request("loginByToken", token);
        }

        return { socket, received, request, loginAs, close: () => ws.close() };
    }

    return {
        store,
        settings,
        server,
        realtime,
        heartbeatData,
        dataPaths,
        connect,
        async dispose() {
            await connections.dispose();
            await settings.dispose();
            await store.close();
            fs.rmSync(directory, { recursive: true, force: true });
        },
    };
}

export type Client = Awaited<ReturnType<Awaited<ReturnType<typeof createSocketHandlers>>["connect"]>>;

/** Runs `action` once, while a handler waits for the password check. */
export function duringPasswordCheck(action: () => Promise<Reply>) {
    const { verify } = passwordHash;
    return spyOn(passwordHash, "verify").mockImplementationOnce(async (plain, hash) => {
        const valid = await verify(plain, hash);
        await action();
        return valid;
    });
}

/** What can happen to the login of a socket while one of its events waits. */
export const interruptions: Array<[string, (client: Client) => Promise<Reply>]> = [
    ["a logout", (client) => client.request("logout")],
    ["a login to another account", (client) => client.loginAs(accounts.other)],
];
