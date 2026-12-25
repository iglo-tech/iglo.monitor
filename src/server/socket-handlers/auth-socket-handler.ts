import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createSession, findSession, login } from "@/server/auth";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { createVersionChecker } from "@/server/check-version";
import {
    sendAPIKeyList,
    sendDockerHostList,
    sendInfo,
    sendMonitorTypeList,
    sendNotificationList,
    sendProxyList,
    sendRemoteBrowserList,
} from "@/server/client";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { heartbeatList } from "@/server/heartbeat-list";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { describeFailure } from "@/server/listener-failure";
import { log } from "@/server/logger";
import type { MonitorRuntimeRegistry } from "@/server/monitor-runtime-registry";
import { AccountRepository } from "@/server/repositories/accounts";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { AuthLimits } from "@/server/services/auth-limits";
import { logModule } from "@/server/services/logging";
import { Setup } from "@/server/services/setup";
import type { Settings } from "@/server/settings";
import { clearTwoFAState, consumeToken } from "@/server/socket-handlers/two-factor-socket-handler";
import type { TwoFactorSocket } from "@/server/socket-handlers/two-factor-socket-handler";
import { isReplyFunction, onOpenRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";
import type { StatsPublisher } from "@/server/stats-publisher";

type AuthSocket = TwoFactorSocket & {
    readonly id: string;
    readonly rooms: ReadonlySet<number | string | null>;
    userID: number | null;
    sessionID: string | null;
    join(room: number | string): void;
    leave(room: number | string | null): void;
    disconnect(): void;
    emit(event: string, ...args: Array<unknown>): void;
};

/** What a login sends. Every wrong value gets the reply of a wrong password. */
const Credentials = Schema.Struct({
    username: Schema.optionalKey(Schema.Unknown),
    password: Schema.optionalKey(Schema.Unknown),
    token: Schema.optionalKey(Schema.Unknown),
});
const decodeCredentials = Schema.decodeUnknownOption(Credentials);

const incorrectCredentials = { ok: false, msg: "authIncorrectCreds", msgi18n: true };
const invalidToken = { ok: false, msg: "authInvalidToken", msgi18n: true };

/** Removes everything that a login gave the socket, so that it gets no more updates of that account. */
function leaveAccount(socket: AuthSocket) {
    for (const room of socket.rooms) {
        if (room !== socket.id) {
            socket.leave(room);
        }
    }
    clearTwoFAState(socket);
}

/** Login, logout and the setup of the first account. These events work without a login. */
export function authSocketHandler(
    socket: AuthSocket,
    runtime: RepositoryRuntime & SessionRuntime<AccountRepository | AuthLimits | SessionRepository | Setup>,
    server: Pick<IgloMonitorServer, "sendMonitorList" | "sendMaintenanceList"> & {
        getClientIP(client: AuthSocket): Promise<string>;
        jwtSecret: string | null;
        monitorTypeList: MonitorRuntimeRegistry["monitorTypeList"];
    },
    io: Pick<BunRealtimeAdapter, "to"> & {
        sockets: { sockets: ReadonlyMap<string, AuthSocket> };
    },
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>,
    stats: StatsPublisher
) {
    const left = Deferred.makeUnsafe<void>();
    socket.on("disconnect", async () => {
        Deferred.doneUnsafe(left, Effect.void);
        clearTwoFAState(socket);
    });
    const clientAddress = Effect.promise(() => server.getClientIP(socket));

    async function sendHeartbeats(monitorID: string) {
        const { userID } = socket;
        const list = await runtime.runPromise(heartbeatList(monitorID));
        if (socket.userID === userID) {
            socket.emit("heartbeatList", monitorID, list, false);
        }
    }

    /** Makes the socket part of the account before anything waits, then sends what the account has. */
    async function afterLogin(user: { id: number }) {
        if (socket.userID !== user.id) {
            leaveAccount(socket);
        }
        socket.userID = user.id;
        socket.join(user.id);

        const monitorList = await server.sendMonitorList(socket);
        await Promise.allSettled([
            sendInfo(server, settings, versionChecker, socket),
            server.sendMaintenanceList(socket),
            sendNotificationList(runtime, io, socket),
            sendProxyList(runtime, io, socket),
            sendDockerHostList(runtime, io, socket),
            sendAPIKeyList(runtime, io, socket),
            sendRemoteBrowserList(runtime, io, socket),
            sendMonitorTypeList(server.monitorTypeList, io, socket),
        ]);

        // The client may have logged out or changed its account while the lists were sent.
        if (socket.userID !== user.id) {
            return;
        }

        // Push recent heartbeat history + stats so the dashboard/bars/charts are populated
        // immediately on login, not only after the next live check arrives.
        const monitorPromises = [];
        for (const monitorID in monitorList) {
            monitorPromises.push(sendHeartbeats(monitorID));
            monitorPromises.push(stats.publish(user.id, monitorID));
        }

        await Promise.all(monitorPromises);

        // Set server timezone from client browser if not set
        // It should be run once only
        if (!(await settings.get("initServerTimezone"))) {
            log.debug("server", "emit initServerTimezone");
            socket.emit("initServerTimezone");
        }
    }

    /** Starts the session of a user whose password was checked, unless the password or 2FA changed since then. */
    const finishLogin = Effect.fnUntraced(function* (user: Account, username: string, address: string) {
        const sessions = yield* SessionRepository;
        const session = yield* createSession(user, server.jwtSecret);
        const stored = yield* AccountRepository.use((accounts) => accounts.find(user.id));

        // Nothing may wait between this check and `afterLogin`, which makes the socket part of the account:
        // a password change disconnects only the clients of the account.
        if (stored === undefined || stored.password !== user.password) {
            yield* sessions.end(session.id, user.id);
            yield* Effect.logWarning(`The password changed during the login of user ${username}. IP=${address}`);
            return incorrectCredentials;
        }
        if (user.twofa_status === 0 && stored.twofa_status !== 0) {
            yield* sessions.end(session.id, user.id);
            yield* Effect.logInfo(`2FA was turned on during the login of user ${username}. IP=${address}`);
            return { tokenRequired: true };
        }

        yield* Effect.promise(() => {
            socket.sessionID = session.id;
            return afterLogin(user);
        });
        yield* Effect.logInfo(`Successfully logged in user ${username}. IP=${address}`);
        return { ok: true, token: session.token };
    });

    const loginWithPassword = Effect.fnUntraced(function* (credentials: typeof Credentials.Type, address: string) {
        const limits = yield* AuthLimits;
        const { username, password, token } = credentials;
        const name = typeof username === "string" ? username : "invalid";
        const limitedName = typeof username === "string" ? username.trim().toLowerCase() : "invalid";
        yield* limits
            .tryLogin(limitedName, address)
            .pipe(Effect.tapError(() => Effect.logInfo(`Too many failed requests for user ${name}. IP=${address}`)));

        const user = yield* login(username, password, Deferred.await(left));
        if (user === undefined) {
            yield* Effect.logWarning(`Incorrect username or password for user ${name}. IP=${address}`);
            return incorrectCredentials;
        }
        yield* limits.forgetLogins(limitedName);

        if (user.twofa_status !== 0) {
            if (!token) {
                yield* Effect.logInfo(`2FA token required for user ${name}. IP=${address}`);
                return { tokenRequired: true };
            }
            yield* limits.tryAccount(user.id);
            if (!(yield* consumeToken(user.id, token, user.twofa_secret))) {
                yield* Effect.logWarning(`Invalid token provided for user ${name}. IP=${address}`);
                return invalidToken;
            }
            yield* limits.forgetAccount(user.id);
        }
        return yield* finishLogin(user, name, address);
    });

    // Without credentials, or without a function for the reply, it does nothing and says nothing.
    socket.on("login", async (credentials: unknown, reply: unknown) => {
        if (!credentials || !isReplyFunction(reply)) {
            return;
        }
        const answer = await runtime.runPromise(
            Effect.gen(function* () {
                const address = yield* clientAddress;
                yield* Effect.logInfo(`Login by username + password. IP=${address}`);
                return yield* loginWithPassword(
                    Option.getOrElse(decodeCredentials(credentials), () => ({})),
                    address
                );
            }).pipe(
                Effect.catchTags({
                    TooManyAttempts: ({ message }) => Effect.succeed({ ok: false, msg: message }),
                    ServerBusy: ({ message }) => Effect.succeed({ ok: false, msg: message }),
                    ClientLeft: () => Effect.as(Effect.logInfo("A client left before its login"), incorrectCredentials),
                }),
                Effect.annotateLogs(logModule("auth"))
            )
        );
        reply(answer);
    });

    const loginByToken = Effect.fnUntraced(function* (token: unknown, address: string) {
        const { username, user, sessionID } = yield* findSession(token, server.jwtSecret);
        if (user === undefined) {
            yield* Effect.logInfo(`Inactive or deleted user ${String(username)}. IP=${address}`);
            return { ok: false, msg: "authUserInactiveOrDeleted", msgi18n: true };
        }
        yield* Effect.promise(() => {
            socket.sessionID = sessionID;
            return afterLogin(user);
        });
        yield* Effect.logInfo(`Successfully logged in user ${String(username)}. IP=${address}`);
        return { ok: true };
    });

    /** The browser forgets a token that is refused. If the connection closes instead, it tries the token again. */
    const closeAfterFailure = (cause: Cause.Cause<unknown>) =>
        Effect.logError(`A login by token failed: ${describeFailure(Cause.squash(cause))}`).pipe(
            Effect.andThen(Effect.sync(() => socket.disconnect())),
            Effect.as({ ok: false })
        );

    onOpenRequest(
        runtime,
        socket,
        { event: "loginByToken", count: 1 },
        Effect.fnUntraced(
            function* ([token]) {
                const address = yield* clientAddress;
                yield* Effect.logInfo(`Login by token. IP=${address}`);
                return yield* loginByToken(token, address).pipe(
                    Effect.catchTag("TokenRefused", ({ message }) =>
                        Effect.logError(`Invalid token. IP=${address}`).pipe(
                            Effect.andThen(Effect.logError(message, `IP=${address}`)),
                            Effect.as(invalidToken)
                        )
                    )
                );
            },
            Effect.catchCause(closeAfterFailure),
            Effect.annotateLogs(logModule("auth"))
        )
    );

    // Its reply is optional, and has nothing in it.
    socket.on("logout", async (reply: unknown) => {
        const { userID, sessionID } = socket;
        await runtime.runPromise(SessionRepository.use((sessions) => sessions.end(sessionID, userID)));
        // Clients that are logged out, or logged in with authentication turned off, have no session.
        if (typeof sessionID === "string") {
            for (const connectedSocket of io.sockets.sockets.values()) {
                if (connectedSocket !== socket && connectedSocket.sessionID === sessionID) {
                    connectedSocket.disconnect();
                }
            }
        }
        leaveAccount(socket);
        socket.userID = null;
        socket.sessionID = null;

        if (isReplyFunction(reply)) {
            reply();
        }
    });

    onOpenRequest(runtime, socket, { event: "needSetup", count: 0 }, () => Setup.use(({ isNeeded }) => isNeeded));

    onOpenRequest(runtime, socket, { event: "setup", count: 2 }, ([username, password]) =>
        Setup.use((setup) => setup.createAccount(username, password)).pipe(
            Effect.as({ ok: true, msg: "successAdded", msgi18n: true }),
            Effect.catchTags({
                SetupRefused: ({ message, msgi18n }) => Effect.succeed({ ok: false, msg: message, msgi18n }),
                SqliteError: ({ message }) => Effect.succeed({ ok: false, msg: message, msgi18n: false }),
            })
        )
    );

    return { afterLogin };
}
