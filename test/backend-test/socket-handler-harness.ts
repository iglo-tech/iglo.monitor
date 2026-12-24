import { spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { defaultAppConfig } from "@/../test/app-config";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { createVersionChecker } from "@/server/check-version";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { createSession } from "@/server/auth";
import { NotificationProviderRegistry } from "@/server/notification-provider-registry";
import passwordHash from "@/server/password-hash";
import { KeyedRateLimiter } from "@/server/rate-limiter";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { dataPathsIn } from "@/server/services/data-directory";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { authSocketHandler, clearTwoFAState } from "@/server/socket-handlers/auth-socket-handler";
import { settingsSocketHandler } from "@/server/socket-handlers/settings-socket-handler";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

type AuthSocket = Parameters<typeof authSocketHandler>[0];
type SettingsSocket = Parameters<typeof settingsSocketHandler>[0];

/** The parts of a server socket, which has no types yet, that the tests use. */
export type ServerSocket = AuthSocket &
    SettingsSocket & {
        id: string;
        dispatch(message: { type: "event"; event: string; args: Array<unknown> }): Promise<void>;
    };

/** The server side of a WebSocket, without a network. */
type Connection = {
    data: { headers: Record<string, string>; remoteAddress: string; socket?: ServerSocket };
    readyState: number;
    send(message: string): void;
    close(): void;
};

/** The parts of the realtime adapter, which has no types yet, that the tests use. */
type Adapter = {
    setConnectionInitializer(initializer: (socket: ServerSocket) => void): void;
    open(ws: Connection): Promise<void>;
    close(ws: Connection): void;
};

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

type Start = (userID: number | null, monitorID: number) => Promise<void>;

/** Stands in for the service that runs the monitors. It changes the database as the service does, but runs no check. */
export function fakeMonitorLifecycle(store: SQLiteStore, start: Start) {
    const remove: Start = async (userID, monitorID) => {
        await store.exec("DELETE FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]);
    };
    const startAndAnnounce = async (userID: number | null, monitorID: number, announce?: () => Promise<void>) => {
        await start(userID, monitorID);
        await announce?.();
    };
    return {
        start: startAndAnnounce,
        pause: startAndAnnounce,
        change: <A>(
            userID: number | null,
            monitorID: number,
            work: (inTurn: Record<"restart" | "remove", () => Promise<void>>) => Promise<A>
        ) => work({ restart: () => start(userID, monitorID), remove: () => remove(userID, monitorID) }),
        remove,
        removeFromGroup: async (userID: number | null, _groupID: number, monitorID: number) => {
            await remove(userID, monitorID);
            return [monitorID];
        },
        refresh: async () => {},
    };
}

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
    const repositories = makeRepositories(store);
    const jwtSecret = "test-secret";
    const dataPaths = dataPathsIn(directory);
    const server = new IgloMonitorServer(store, settings, defaultAppConfig, dataPaths, () => {}, repositories);
    const realtime = new BunRealtimeAdapter(server, settings);
    const io: Adapter = realtime;
    Object.assign(server, { io, jwtSecret });
    const versionChecker = createVersionChecker(settings);
    const heartbeatData = new HeartbeatDataPlane(store);
    const limits = { tokensPerInterval: 100, interval: "minute", fireImmediately: true, errorMessage: "Too many" };
    const limiter = new KeyedRateLimiter(limits);

    const sockets = new Map<string, ServerSocket>();
    io.setConnectionInitializer((socket: ServerSocket) => {
        sockets.set(socket.id, socket);
        clearTwoFAState(socket);
        authSocketHandler(
            socket,
            repositories,
            {
                jwtSecret,
                monitorTypeList: {},
                getClientIP: (client) => server.getClientIP(client),
                sendMonitorList: (client) => server.sendMonitorList(client),
                sendMaintenanceList: (client) => server.sendMaintenanceList(client),
            },
            { to: (room) => realtime.to(room), sockets: { sockets } },
            settings,
            versionChecker,
            heartbeatData,
            { needSetup: false, setupInProgress: false },
            limiter,
            limiter
        );
        settingsSocketHandler(
            socket,
            repositories,
            server,
            realtime,
            settings,
            versionChecker,
            new NotificationProviderRegistry(settings)
        );
    });

    async function connect() {
        const received: Array<string> = [];
        const ws: Connection = {
            data: { headers: {}, remoteAddress: "127.0.0.1" },
            readyState: WebSocket.OPEN,
            send: (message) => received.push(message),
            close() {
                ws.readyState = WebSocket.CLOSED;
                io.close(ws);
            },
        };
        await io.open(ws);
        const { socket } = ws.data;
        if (!socket) {
            throw new Error("The server did not create a socket");
        }

        /** Runs an event with its real handler and resolves to the reply. */
        async function request(event: string, ...args: Array<unknown>) {
            const { promise, resolve } = Promise.withResolvers<Reply>();
            await socket?.dispatch({ type: "event", event, args: [...args, resolve] });
            return promise;
        }

        /** Logs in with a stored session, as a browser does with its token. */
        async function loginAs({ id }: { id: number }) {
            const user = await repositories.runPromise(AccountRepository.use((accounts) => accounts.find(id)));
            if (!user) {
                throw new Error(`There is no account ${id}`);
            }
            const { token } = await createSession(repositories, user, jwtSecret);
            return request("loginByToken", token);
        }

        return { socket, received, request, loginAs, close: () => ws.close() };
    }

    return {
        store,
        settings,
        repositories,
        server,
        realtime,
        heartbeatData,
        dataPaths,
        connect,
        async dispose() {
            await settings.dispose();
            await repositories.dispose();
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

/** Runs `action` once, right after a handler has stored a session. */
export async function afterSessionStart(
    { repositories }: Pick<Awaited<ReturnType<typeof createSocketHandlers>>, "repositories">,
    action: () => Promise<Reply>
) {
    const sessions = await repositories.runPromise(SessionRepository);
    return spyOn(sessions, "start").mockImplementationOnce((userID) =>
        Effect.tap(sessions.start(userID), () => Effect.promise(action))
    );
}

/** What can happen to the login of a socket while one of its events waits. */
export const interruptions: Array<[string, (client: Client) => Promise<Reply>]> = [
    ["a logout", (client) => client.request("logout")],
    ["a login to another account", (client) => client.loginAs(accounts.other)],
];
