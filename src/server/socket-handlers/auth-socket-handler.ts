import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { createSession, findSession, login } from "@/server/auth";
import type { BunRealtimeAdapter, Emitter } from "@/server/bun-websocket-server";
import type { createVersionChecker } from "@/server/check-version";
import {
    sendAPIKeyList,
    sendDockerHostList,
    sendInfo,
    sendMaintenanceList,
    sendMonitorTypeList,
    sendNotificationList,
    sendProxyList,
    sendRemoteBrowserList,
} from "@/server/client";
import type { InfoServer } from "@/server/client";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { heartbeatList } from "@/server/heartbeat-list";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { describeFailure } from "@/server/listener-failure";
import type { MonitorRuntimeRegistry } from "@/server/monitor-runtime-registry";
import { AccountRepository } from "@/server/repositories/accounts";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { AuthLimits } from "@/server/services/auth-limits";
import { logModule } from "@/server/services/logging";
import { MonitorStats } from "@/server/services/monitor-stats";
import { Setup } from "@/server/services/setup";
import type { Settings } from "@/server/settings";
import { clearTwoFAState, consumeToken } from "@/server/socket-handlers/two-factor-socket-handler";
import type { TwoFactorSocket } from "@/server/socket-handlers/two-factor-socket-handler";
import { isReplyFunction, onOpenRequest } from "@/server/socket-session";
import type { AnswerCheck, SessionRuntime } from "@/server/socket-session";

type AuthSocket = Emitter &
    TwoFactorSocket & {
        on(event: string, listener: (...args: Array<unknown>) => Promise<void> | void): void;
        readonly id: string;
        readonly rooms: ReadonlySet<number | string | null>;
        userID: number | null;
        sessionID: string | null;
        join(room: number | string): void;
        leave(room: number | string | null): void;
        disconnect(): void;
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

/** Makes the socket part of an account. It does not wait, so it can follow a check of the account at once. */
function joinAccount(socket: AuthSocket, userID: number) {
    if (socket.userID !== userID) {
        leaveAccount(socket);
    }
    socket.userID = userID;
    socket.join(userID);
}

/** Login, logout and the setup of the first account. These events work without a login. */
export function authSocketHandler(
    socket: AuthSocket,
    runtime: SessionRuntime<AuthLimits | ManagedRuntime.Services<RepositoryRuntime> | MonitorStats | Setup>,
    server: InfoServer &
        Pick<IgloMonitorServer, "sendMonitorList"> & {
            getClientIP(client: AuthSocket): Promise<string>;
            jwtSecret: string | null;
            monitorTypeList: MonitorRuntimeRegistry["monitorTypeList"];
        },
    io: Pick<BunRealtimeAdapter, "to"> & {
        sockets: { sockets: ReadonlyMap<string, AuthSocket> };
    },
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>
) {
    const left = Deferred.makeUnsafe<void>();
    socket.on("disconnect", () => {
        Deferred.doneUnsafe(left, Effect.void);
        clearTwoFAState(socket);
    });
    const clientAddress = Effect.promise(() => server.getClientIP(socket));

    const sendHeartbeats = (userID: number, monitorID: string) =>
        Effect.map(heartbeatList(monitorID), (list) => {
            if (socket.userID === userID) {
                socket.emit("heartbeatList", monitorID, list, false);
            }
        });

    /** Sends what the account has to a socket that has just become a part of it. */
    const sendAccount = Effect.fnUntraced(function* (userID: number) {
        const monitorList: object = yield* Effect.promise(() => server.sendMonitorList({ userID }));

        const current = socket.userID;
        // A list that fails is left out, and the login goes on.
        yield* Effect.all(
            [
                Effect.exit(sendInfo(server, settings, versionChecker, socket)),
                Effect.exit(sendMaintenanceList(io, current)),
                Effect.exit(sendNotificationList(io, current)),
                Effect.exit(sendProxyList(io, current)),
                Effect.exit(sendDockerHostList(io, current)),
                Effect.exit(sendAPIKeyList(io, current)),
                Effect.exit(sendRemoteBrowserList(io, current)),
                Effect.exit(sendMonitorTypeList(io, current, server.monitorTypeList)),
            ],
            { concurrency: "unbounded", discard: true }
        );

        // The client may have logged out or changed its account while the lists were sent.
        if (socket.userID !== userID) {
            return;
        }

        // The bars and charts are then complete at once, and not only after the next check. If one monitor fails, the
        // others are still sent.
        const stats = yield* MonitorStats;
        const sent = yield* Effect.all(
            Object.keys(monitorList).flatMap((monitorID) => [
                Effect.exit(sendHeartbeats(userID, monitorID)),
                Effect.exit(stats.publish(userID, monitorID)),
            ]),
            { concurrency: "unbounded" }
        );
        yield* Exit.asVoidAll(sent);

        // The first browser that logs in tells the server its timezone.
        if (!(yield* Effect.promise(() => settings.get("initServerTimezone")))) {
            yield* Effect.annotateLogs(Effect.logDebug("emit initServerTimezone"), logModule("server"));
            socket.emit("initServerTimezone");
        }
    });

    /** Starts the session of a user whose password was checked, unless the password or 2FA changed since then. */
    const finishLogin = Effect.fnUntraced(function* (user: Account, username: string, address: string) {
        const sessions = yield* SessionRepository;
        const session = yield* createSession(user, server.jwtSecret);
        const stored = yield* AccountRepository.use((accounts) => accounts.find(user.id));

        // Nothing may wait between this check and `joinAccount`: a password change disconnects only the clients of the
        // account.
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

        socket.sessionID = session.id;
        joinAccount(socket, user.id);
        yield* sendAccount(user.id);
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

    const answerLogin = Effect.fnUntraced(
        function* (credentials: unknown) {
            const address = yield* clientAddress;
            yield* Effect.logInfo(`Login by username + password. IP=${address}`);
            return yield* loginWithPassword(
                Option.getOrElse(decodeCredentials(credentials), () => ({})),
                address
            );
        },
        Effect.catchTags({
            TooManyAttempts: ({ message }) => Effect.succeed({ ok: false, msg: message }),
            ServerBusy: ({ message }) => Effect.succeed({ ok: false, msg: message }),
            ClientLeft: () => Effect.as(Effect.logInfo("A client left before its login"), incorrectCredentials),
        }),
        Effect.annotateLogs(logModule("auth"))
    );

    // Without credentials, or without a function for the reply, it does nothing and says nothing.
    socket.on("login", (credentials: unknown, reply: unknown) =>
        credentials && isReplyFunction(reply)
            ? runtime.runPromise(
                  Effect.map(answerLogin(credentials), (answer) =>
                      reply(answer satisfies AnswerCheck<"login", typeof answer>)
                  )
              )
            : undefined
    );

    const loginByToken = Effect.fnUntraced(function* (token: unknown, address: string) {
        const { username, user, sessionID } = yield* findSession(token, server.jwtSecret);
        if (user === undefined) {
            yield* Effect.logInfo(`Inactive or deleted user ${String(username)}. IP=${address}`);
            return { ok: false, msg: "authUserInactiveOrDeleted", msgi18n: true };
        }
        socket.sessionID = sessionID;
        joinAccount(socket, user.id);
        yield* sendAccount(user.id);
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

    const logOut = Effect.gen(function* () {
        const { userID, sessionID } = socket;
        yield* SessionRepository.use((sessions) => sessions.end(sessionID, userID));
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
    });

    // Its reply is optional, and has nothing in it.
    socket.on("logout", (reply: unknown) =>
        runtime.runPromise(Effect.map(logOut, () => (isReplyFunction(reply) ? reply() : undefined)))
    );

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

    return {
        /** For a client that needs no login. It joins the account before this returns. */
        logInAutomatically: (user: { id: number }) => {
            joinAccount(socket, user.id);
            return runtime.runPromise(sendAccount(user.id));
        },
    };
}
