import {
    sendAPIKeyList,
    sendDockerHostList,
    sendInfo,
    sendMonitorTypeList,
    sendNotificationList,
    sendProxyList,
    sendRemoteBrowserList,
} from "@/server/client";
import { log } from "@/server/logger";
import { createSession, login } from "@/server/auth";
import jwt from "@/server/jwt";
import { AccountRepository } from "@/server/repositories/accounts";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { passwordStrength } from "@/server/password-strength";
import { doubleCheckPassword } from "@/server/server-auth-helpers";
import { checkLogin, checkSameClient } from "@/server/socket-auth";
import { encodeSecretForUri, verify as verifyTotp } from "@/server/totp";
import TranslatableError from "@/server/translatable-error";
import * as passwordHash from "@/server/password-hash";
import { SHAKE256_LENGTH, shake256 } from "@/server/hash";
import { genSecret } from "@/util/random";

import type { RepositoryRuntime } from "@/server/app-runtime";
import type { MonitorRuntimeRegistry } from "@/server/monitor-runtime-registry";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { Settings } from "@/server/settings";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { createVersionChecker } from "@/server/check-version";
import { heartbeatList } from "@/server/heartbeat-list";
import type { loginRateLimiter as LoginRateLimiter, twoFaRateLimiter as TwoFaRateLimiter } from "@/server/rate-limiter";
import type { StatsPublisher } from "@/server/stats-publisher";

type TwoFAState = {
    pendingTwoFASecret: string | null;
    twoFAVerified: boolean;
    twoFAVerifiedSecret: string | null;
};

type AuthSocket = TwoFAState & {
    id: string;
    rooms: ReadonlySet<number | string | null>;
    userID: number | null;
    sessionID: string | null;
    connected: boolean;
    join(room: number | string): void;
    leave(room: number | string | null): void;
    disconnect(): void;
    emit(event: string, ...args: Array<unknown>): void;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

type AuthError = Error & { msgi18n?: boolean };

type AuthAck = (result?: Record<string, unknown>) => void;

// 2FA / notp verification defaults
const twoFAVerifyOptions = {
    window: 1,
    time: 30,
};

export function clearTwoFAState(socket: TwoFAState) {
    socket.pendingTwoFASecret = null;
    socket.twoFAVerified = false;
    socket.twoFAVerifiedSecret = null;
}

/** Removes everything that a login gave the socket, so that it gets no more updates of that account. */
function leaveAccount(socket: AuthSocket) {
    for (const room of socket.rooms) {
        if (room !== socket.id) {
            socket.leave(room);
        }
    }
    clearTwoFAState(socket);
}

export function authSocketHandler(
    socket: AuthSocket,
    runtime: RepositoryRuntime,
    server: Pick<IgloMonitorServer, "getClientIP" | "sendMonitorList" | "sendMaintenanceList"> & {
        jwtSecret: string;
        monitorTypeList: MonitorRuntimeRegistry["monitorTypeList"];
    },
    io: Pick<BunRealtimeAdapter, "to"> & {
        sockets: { sockets: ReadonlyMap<string, AuthSocket> };
    },
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>,
    stats: StatsPublisher,
    authState: { needSetup: boolean; setupInProgress: boolean },
    loginRateLimiter: Pick<typeof LoginRateLimiter, "pass" | "reset">,
    twoFaRateLimiter: Pick<typeof TwoFaRateLimiter, "pass" | "reset">
) {
    const consumeToken = (userID: number, token: string) =>
        runtime.runPromise(AccountRepository.use((accounts) => accounts.consumeToken(userID, token)));

    async function sendHeartbeats(monitorID: string) {
        const { userID } = socket;
        const list = await runtime.runPromise(heartbeatList(monitorID));
        if (socket.userID === userID) {
            socket.emit("heartbeatList", monitorID, list, false);
        }
    }

    async function afterLogin(user: { id: number }) {
        if (socket.userID !== user.id) {
            leaveAccount(socket);
        }
        socket.userID = user.id;
        socket.join(user.id);

        let monitorList = await server.sendMonitorList(socket);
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
        for (let monitorID in monitorList) {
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
    async function finishLogin(user: Account, username: string, clientIP: string, callback: AuthAck) {
        const session = await createSession(runtime, user, server.jwtSecret);
        const stored = await runtime.runPromise(AccountRepository.use((accounts) => accounts.find(user.id)));

        // Nothing may wait between this check and `afterLogin`, which makes the socket part of the account:
        // a password change disconnects only the clients of the account.
        if (!stored || stored.password !== user.password) {
            await runtime.runPromise(SessionRepository.use((sessions) => sessions.end(session.id, user.id)));
            log.warn("auth", `The password changed during the login of user ${username}. IP=${clientIP}`);
            callback({
                ok: false,
                msg: "authIncorrectCreds",
                msgi18n: true,
            });
            return;
        }
        if (user.twofa_status === 0 && stored.twofa_status !== 0) {
            await runtime.runPromise(SessionRepository.use((sessions) => sessions.end(session.id, user.id)));
            log.info("auth", `2FA was turned on during the login of user ${username}. IP=${clientIP}`);
            callback({ tokenRequired: true });
            return;
        }

        socket.sessionID = session.id;
        await afterLogin(user);

        log.info("auth", `Successfully logged in user ${username}. IP=${clientIP}`);

        callback({
            ok: true,
            token: session.token,
        });
    }

    socket.on("loginByToken", async (token: string, callback: AuthAck) => {
        const clientIP = await server.getClientIP(socket);

        log.info("auth", `Login by token. IP=${clientIP}`);

        try {
            let decoded = jwt.verify(token, server.jwtSecret);

            log.info("auth", "Username from JWT: " + decoded.username);

            let user = await runtime.runPromise(
                AccountRepository.use((accounts) => accounts.findActiveByName(decoded.username))
            );

            if (user) {
                // Check if the password changed
                if (decoded.h !== shake256(user.password, SHAKE256_LENGTH)) {
                    throw new Error("The token is invalid due to password change or old token");
                }
                if (
                    !(await runtime.runPromise(SessionRepository.use((sessions) => sessions.has(decoded.sid, user.id))))
                ) {
                    throw new Error("The session has been revoked");
                }

                log.debug("auth", "afterLogin");
                socket.sessionID = decoded.sid;
                await afterLogin(user);
                log.debug("auth", "afterLogin ok");

                log.info("auth", `Successfully logged in user ${decoded.username}. IP=${clientIP}`);

                callback({
                    ok: true,
                });
            } else {
                log.info("auth", `Inactive or deleted user ${decoded.username}. IP=${clientIP}`);

                callback({
                    ok: false,
                    msg: "authUserInactiveOrDeleted",
                    msgi18n: true,
                });
            }
        } catch (error) {
            log.error("auth", `Invalid token. IP=${clientIP}`);
            if ((error as AuthError).message) {
                log.error("auth", (error as AuthError).message, `IP=${clientIP}`);
            }
            callback({
                ok: false,
                msg: "authInvalidToken",
                msgi18n: true,
            });
        }
    });

    socket.on("login", async (data: { username: string; password: string; token?: string }, callback: AuthAck) => {
        const clientIP = await server.getClientIP(socket);

        log.info("auth", `Login by username + password. IP=${clientIP}`);

        // Checking
        if (typeof callback !== "function") {
            return;
        }

        if (!data) {
            return;
        }

        const rateLimitKey = typeof data.username === "string" ? data.username.trim().toLowerCase() : "invalid";
        // Login Rate Limit
        if (!(await loginRateLimiter.pass(callback, 1, rateLimitKey, clientIP))) {
            log.info("auth", `Too many failed requests for user ${data.username}. IP=${clientIP}`);
            return;
        }

        let user = await login(runtime, data.username, data.password);

        if (user) {
            loginRateLimiter.reset(rateLimitKey);
            if (user.twofa_status === 0) {
                await finishLogin(user, data.username, clientIP, callback);
                return;
            }

            if (!data.token) {
                log.info("auth", `2FA token required for user ${data.username}. IP=${clientIP}`);

                callback({
                    tokenRequired: true,
                });
            }

            if (data.token) {
                if (!(await twoFaRateLimiter.pass(callback, 1, user.id))) {
                    return;
                }
                let verify = verifyTotp(data.token, user.twofa_secret, twoFAVerifyOptions);

                if (verify && (await consumeToken(user.id, data.token))) {
                    twoFaRateLimiter.reset(user.id);
                    await finishLogin(user, data.username, clientIP, callback);
                } else {
                    log.warn("auth", `Invalid token provided for user ${data.username}. IP=${clientIP}`);

                    callback({
                        ok: false,
                        msg: "authInvalidToken",
                        msgi18n: true,
                    });
                }
            }
        } else {
            log.warn("auth", `Incorrect username or password for user ${data.username}. IP=${clientIP}`);

            callback({
                ok: false,
                msg: "authIncorrectCreds",
                msgi18n: true,
            });
        }
    });

    socket.on("logout", async (callback: AuthAck) => {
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

        if (typeof callback === "function") {
            callback();
        }
    });

    socket.on("prepare2FA", async (currentPassword: string, callback: AuthAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            if (!(await twoFaRateLimiter.pass(callback, 1, userID))) {
                return;
            }
            const user = await doubleCheckPassword(runtime, userID, currentPassword);
            checkSameClient(socket, userID);

            let newSecret = genSecret();
            let encodedSecret = encodeSecretForUri(newSecret);

            let uri = `otpauth://totp/iglo.monitor:${user.username}?secret=${encodedSecret}`;

            socket.pendingTwoFASecret = newSecret;
            socket.twoFAVerified = false;
            socket.twoFAVerifiedSecret = null;
            const prepared = await runtime.runPromise(
                AccountRepository.use((accounts) => accounts.prepareTwoFactor(userID, newSecret))
            );

            if (prepared) {
                twoFaRateLimiter.reset(userID);

                callback({
                    ok: true,
                    uri: uri,
                });
            } else {
                clearTwoFAState(socket);
                callback({
                    ok: false,
                    msg: "2faAlreadyEnabled",
                    msgi18n: true,
                });
            }
        } catch (error) {
            callback({
                ok: false,
                msg: (error as AuthError).message,
            });
        }
    });

    socket.on("save2FA", async (currentPassword: string, callback: AuthAck) => {
        const clientIP = await server.getClientIP(socket);

        try {
            checkLogin(socket);
            const { userID } = socket;
            if (!(await twoFaRateLimiter.pass(callback, 1, userID))) {
                return;
            }
            await doubleCheckPassword(runtime, userID, currentPassword);
            checkSameClient(socket, userID);
            const secret = socket.twoFAVerifiedSecret;
            if (!socket.pendingTwoFASecret || !socket.twoFAVerified || secret !== socket.pendingTwoFASecret) {
                throw new Error("Verify the 2FA token before enabling 2FA");
            }

            clearTwoFAState(socket);
            const saved = await runtime.runPromise(
                AccountRepository.use((accounts) => accounts.enableTwoFactor(userID, secret))
            );
            if (!saved) {
                throw new Error("2FA setup changed. Prepare a new token before enabling 2FA");
            }

            twoFaRateLimiter.reset(userID);

            log.info("auth", `Saved 2FA token. IP=${clientIP}`);

            callback({
                ok: true,
                msg: "2faEnabled",
                msgi18n: true,
            });
        } catch (error) {
            log.error("auth", `Error changing 2FA token. IP=${clientIP}`);

            callback({
                ok: false,
                msg: (error as AuthError).message,
            });
        }
    });

    socket.on("disable2FA", async (currentPassword: string, callback: AuthAck) => {
        const clientIP = await server.getClientIP(socket);

        try {
            checkLogin(socket);
            const { userID } = socket;
            if (!(await twoFaRateLimiter.pass(callback, 1, userID))) {
                return;
            }
            await doubleCheckPassword(runtime, userID, currentPassword);
            checkSameClient(socket, userID);
            clearTwoFAState(socket);
            await runtime.runPromise(AccountRepository.use((accounts) => accounts.disableTwoFactor(userID)));
            twoFaRateLimiter.reset(userID);

            log.info("auth", `Disabled 2FA token. IP=${clientIP}`);

            callback({
                ok: true,
                msg: "2faDisabled",
                msgi18n: true,
            });
        } catch (error) {
            log.error("auth", `Error disabling 2FA token. IP=${clientIP}`);

            callback({
                ok: false,
                msg: (error as AuthError).message,
            });
        }
    });

    socket.on("verifyToken", async (token: string, currentPassword: string, callback: AuthAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;
            if (!(await twoFaRateLimiter.pass(callback, 1, userID))) {
                return;
            }
            const user = await doubleCheckPassword(runtime, userID, currentPassword);
            checkSameClient(socket, userID);
            const secret = socket.pendingTwoFASecret;
            if (!secret) {
                throw new Error("Prepare 2FA before verifying a token");
            }

            let verify = verifyTotp(token, secret, twoFAVerifyOptions);

            if (verify && (await consumeToken(user.id, token))) {
                checkSameClient(socket, userID);
                twoFaRateLimiter.reset(userID);
                socket.twoFAVerified = true;
                socket.twoFAVerifiedSecret = secret;
                callback({
                    ok: true,
                    valid: true,
                });
            } else {
                callback({
                    ok: false,
                    msg: "authInvalidToken",
                    msgi18n: true,
                    valid: false,
                });
            }
        } catch (error) {
            callback({
                ok: false,
                msg: (error as AuthError).message,
            });
        }
    });

    socket.on("twoFAStatus", async (callback: AuthAck) => {
        try {
            checkLogin(socket);

            let user = await runtime.runPromise(
                AccountRepository.use((accounts) => accounts.findActive(socket.userID))
            );
            if (!user) {
                throw new Error("You are not logged in.");
            }

            if (user.twofa_status === 1) {
                callback({
                    ok: true,
                    status: true,
                });
            } else {
                callback({
                    ok: true,
                    status: false,
                });
            }
        } catch (error) {
            callback({
                ok: false,
                msg: (error as AuthError).message,
            });
        }
    });

    socket.on("needSetup", async (callback: (ready: boolean) => void) => {
        callback(authState.needSetup);
    });

    socket.on("setup", async (username: string, password: string, callback: AuthAck) => {
        try {
            if (typeof username !== "string" || !username.trim() || username.length > 255) {
                throw new Error("Invalid username");
            }

            if (passwordStrength(password).value === "Too weak") {
                throw new TranslatableError("passwordTooWeak");
            }

            if (!authState.needSetup || authState.setupInProgress) {
                throw new Error(
                    "iglo.monitor has been initialized. If you want to run setup again, please delete the database."
                );
            }

            authState.setupInProgress = true;
            try {
                if (!(await runtime.runPromise(AccountRepository.use(({ none }) => none)))) {
                    throw new Error(
                        "iglo.monitor has been initialized. If you want to run setup again, please delete the database."
                    );
                }

                const hashedPassword = await passwordHash.generate(password);
                const inserted = await runtime.runPromise(
                    AccountRepository.use((accounts) => accounts.addFirst(username.trim(), hashedPassword))
                );

                if (!inserted) {
                    throw new Error(
                        "iglo.monitor has been initialized. If you want to run setup again, please delete the database."
                    );
                }

                authState.needSetup = false;

                callback({
                    ok: true,
                    msg: "successAdded",
                    msgi18n: true,
                });
            } finally {
                authState.setupInProgress = false;
            }
        } catch (e) {
            callback({
                ok: false,
                msg: (e as AuthError).message,
                msgi18n: !!(e as AuthError).msgi18n,
            });
        }
    });

    return { afterLogin };
}
