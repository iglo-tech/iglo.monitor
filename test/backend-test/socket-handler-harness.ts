import { spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { defaultAppConfig } from "@/../test/app-config";
import { makeRealtime } from "@/../test/realtime";
import type { Connection } from "@/server/bun-websocket-server";
import { createVersionChecker } from "@/server/check-version";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { makeHeartbeats } from "@/../test/heartbeats";
import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { createSession } from "@/server/auth";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { dataPathsIn } from "@/server/services/data-directory";
import { withMonitorLifecycle } from "@/../test/monitor-lifecycle";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { authSocketHandler } from "@/server/socket-handlers/auth-socket-handler";
import { notificationSocketHandler } from "@/server/socket-handlers/notification-socket-handler";
import { settingsSocketHandler } from "@/server/socket-handlers/settings-socket-handler";
import { twoFactorSocketHandler } from "@/server/socket-handlers/two-factor-socket-handler";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";
import { testRegistry } from "@/../test/notification-registry";

type Reply = {
    ok?: boolean;
    tokenRequired?: boolean;
    msg?: string;
    uri?: string;
    valid?: boolean;
    token?: string;
    msgi18n?: boolean;
    maintenanceID?: number;
    monitor?: object;
    gameList?: ReadonlyArray<{ pretty: string }>;
    list?: ReadonlyArray<string>;
    content?: string;
};

const password = "correct horse battery staple";
export const accounts = {
    admin: { id: 1, username: "admin", password: `${password} admin` },
    other: { id: 2, username: "other", password: `${password} other` },
};

type Start = (userID: number | null, monitorID: number) => Promise<void>;

/**
 * The repositories with a stand-in for the service that runs the monitors. It changes the database as the service does,
 * but runs no check. `onTurn` runs before a monitor gets its turn.
 */
export function withFakeMonitorLifecycle(
    store: SQLiteStore,
    repositories: ReturnType<typeof makeRepositories>,
    start: Start,
    onTurn: () => Promise<void> = async () => {}
) {
    const startNow = (userID: number | null, monitorID: number) => Effect.promise(() => start(userID, monitorID));
    const startAndAnnounce = <E = never>(
        userID: number | null,
        monitorID: number,
        announce: Effect.Effect<void, E> = Effect.void
    ) => Effect.andThen(startNow(userID, monitorID), announce);
    const remove = (userID: number | null, monitorID: number) =>
        Effect.promise(() => store.exec("DELETE FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]));
    const change = <A, E>(
        userID: number | null,
        monitorID: number,
        work: (inTurn: Record<"restart" | "remove", Effect.Effect<void>>) => Effect.Effect<A, E>
    ) =>
        Effect.andThen(
            Effect.promise(onTurn),
            Effect.suspend(() => work({ restart: startNow(userID, monitorID), remove: remove(userID, monitorID) }))
        );
    return withMonitorLifecycle(repositories, {
        start: startAndAnnounce,
        pause: startAndAnnounce,
        change,
        remove,
        removeFromGroup: (userID, _groupID, monitorID) => Effect.as(remove(userID, monitorID), [monitorID]),
        refresh: () => Effect.void,
    });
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
    const repositories = makeRepositories(store, () => server);
    const jwtSecret = "test-secret";
    const dataPaths = dataPathsIn(directory);
    const connections = await makeRealtime(store);
    const realtime = connections.adapter;
    const server = new IgloMonitorServer(
        store,
        settings,
        defaultAppConfig,
        dataPaths,
        () => {},
        repositories,
        realtime
    );
    Object.assign(server, { jwtSecret });
    const versionChecker = createVersionChecker(settings);
    const heartbeats = makeHeartbeats(store);

    const automaticLogins = new WeakMap<object, ReturnType<typeof authSocketHandler>["logInAutomatically"]>();
    realtime.initialize = (socket) => {
        const { logInAutomatically } = authSocketHandler(
            socket,
            repositories,
            {
                jwtSecret,
                config: defaultAppConfig,
                getTimezone: () => server.getTimezone(),
                getTimezoneOffset: () => server.getTimezoneOffset(),
                isTimezoneFromEnvironment: () => server.isTimezoneFromEnvironment(),
                monitorTypeList: {},
                getClientIP: (client) => server.getClientIP(client),
                sendMonitorList: (client) => server.sendMonitorList(client),
            },
            realtime,
            settings,
            versionChecker
        );
        automaticLogins.set(socket, logInAutomatically);
        twoFactorSocketHandler(socket, repositories, server);
        settingsSocketHandler(socket, repositories, realtime, server, settings, versionChecker);
        notificationSocketHandler(socket, repositories, realtime, server, testRegistry());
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

        /** Runs an event with its real handler, inside the gate for database work, and resolves to the reply. */
        async function request(event: string, ...args: Array<unknown>) {
            const { promise, resolve } = Promise.withResolvers<Reply>();
            if (socket) {
                const work = socket.dispatch(event, [...args, resolve]);
                await repositories.runPromise(DatabaseMaintenance.use((gate) => gate.run(work)));
            }
            return promise;
        }

        /** Logs in with a stored session, as a browser does with its token. */
        async function loginAs({ id }: { id: number }) {
            const user = await repositories.runPromise(AccountRepository.use((accounts) => accounts.find(id)));
            if (!user) {
                throw new Error(`There is no account ${id}`);
            }
            const { token } = await repositories.runPromise(createSession(user, jwtSecret));
            return request("loginByToken", token);
        }

        /** Logs in as the server does while authentication is turned off. */
        const logInAutomatically = (user: { id: number }) => automaticLogins.get(socket)?.(user);

        return { socket, received, request, loginAs, logInAutomatically, close: () => ws.close() };
    }

    return {
        store,
        settings,
        repositories,
        server,
        realtime,
        heartbeats,
        dataPaths,
        connect,
        async dispose() {
            await connections.dispose();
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
