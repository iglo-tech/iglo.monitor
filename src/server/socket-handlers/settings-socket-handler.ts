import { sendInfo, sendNotificationList } from "@/server/client";
import { log } from "@/server/logger";
import { Notification, toNotificationInput } from "@/server/notification";
import { NotificationRepository } from "@/server/repositories/notifications";
import { passwordStrength } from "@/server/password-strength";
import { changePassword, createSession } from "@/server/auth";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { doubleCheckPassword } from "@/server/server-auth-helpers";
import { errorMessage } from "@/server/services/error-message";
import type { StoredValue } from "@/server/services/settings-store";
import { checkLogin, checkSameLogin } from "@/server/socket-auth";
import { getWebpushVapidPublicKey } from "@/server/webpush-vapid";
import TranslatableError from "@/server/translatable-error";

import type { RepositoryRuntime } from "@/server/app-runtime";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { Settings } from "@/server/settings";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { createVersionChecker } from "@/server/check-version";
import type { NotificationProviderRegistry } from "@/server/notification-provider-registry";

type SettingsSocket = {
    id: string;
    userID: number | null;
    sessionID: string | null;
    connected: boolean;
    on(event: string, listener: (...args: never[]) => Promise<void>): void;
};

type SettingsError = Error & { msgi18n?: boolean };

type SettingsAck = (result: Record<string, unknown>) => void;

export function settingsSocketHandler(
    socket: SettingsSocket,
    runtime: RepositoryRuntime,
    server: IgloMonitorServer,
    io: BunRealtimeAdapter,
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>,
    notificationProviderRegistry: NotificationProviderRegistry
): void {
    /** For after a change that is stored, so a failure must not make it look refused. */
    const disconnectOtherClients = (userID: number | null) => {
        try {
            server.disconnectAllSocketClients(userID, socket.id);
        } catch (error) {
            log.error("settings", `The other clients are still connected: ${errorMessage(error)}`);
        }
    };

    socket.on(
        "changePassword",
        async (password: { newPassword: string; currentPassword: string }, callback: SettingsAck) => {
            try {
                checkLogin(socket);
                const { userID, sessionID } = socket;

                if (!password.newPassword) {
                    throw new Error("Invalid new password");
                }

                if (passwordStrength(password.newPassword).value === "Too weak") {
                    throw new TranslatableError("passwordTooWeak");
                }

                let user: Account | null = null;
                // The stored hash can change meanwhile. Then the current password is checked against the new one.
                while (!user) {
                    const checked = await doubleCheckPassword(runtime, userID, password.currentPassword);
                    // Another tab may have ended the session. A client that was logged in automatically has none.
                    if (
                        sessionID &&
                        !(await runtime.runPromise(
                            SessionRepository.use((sessions) => sessions.has(sessionID, userID))
                        ))
                    ) {
                        throw new Error("You are not logged in.");
                    }
                    checkSameLogin(socket, userID);
                    user = await changePassword(runtime, checked, password.newPassword);
                }
                const { id } = user;
                await runtime.runPromise(SessionRepository.use((sessions) => sessions.endAll(id)));
                const session = await createSession(runtime, user, server.jwtSecret);
                // The password is changed, but a client that has left must not get a new login for the account.
                const stayed = socket.connected && socket.userID === userID;
                if (stayed) {
                    socket.sessionID = session.id;
                } else {
                    await runtime.runPromise(SessionRepository.use((sessions) => sessions.end(session.id, id)));
                }

                server.disconnectAllSocketClients(id, socket.id);

                callback({
                    ok: true,
                    ...(stayed && { token: session.token }),
                    msg: "successAuthChangePassword",
                    msgi18n: true,
                });
            } catch (e) {
                callback({
                    ok: false,
                    msg: (e as SettingsError).message,
                    msgi18n: !!(e as SettingsError).msgi18n,
                });
            }
        }
    );

    socket.on("getSettings", async (callback: SettingsAck) => {
        try {
            checkLogin(socket);
            const data = await settings.getSettings("general");

            if (!data.serverTimezone) {
                data.serverTimezone = await server.getTimezone();
            }

            callback({
                ok: true,
                data: data,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as SettingsError).message,
            });
        }
    });

    socket.on(
        "setSettings",
        async (
            data: Record<string, StoredValue> & { serverTimezone?: string },
            currentPassword: string,
            callback: SettingsAck
        ) => {
            try {
                checkLogin(socket);
                // A logout can clear the user ID of the socket while this waits.
                const { userID } = socket;

                // If currently is disabled auth, don't need to check
                // Disabled Auth + Want to Disable Auth => No Check
                // Disabled Auth + Want to Enable Auth => No Check
                // Enabled Auth + Want to Disable Auth => Check!!
                // Enabled Auth + Want to Enable Auth => No Check
                const needsPassword = !(await settings.get("disableAuth")) && Boolean(data.disableAuth);
                if (needsPassword) {
                    await doubleCheckPassword(runtime, userID, currentPassword);
                }

                // A refused request must not change anything, so check this before the first effect.
                if (data.serverTimezone) {
                    server.checkTimezone(data.serverTimezone);
                }

                const previousChromeExecutable = await settings.get("chromeExecutable");
                const previousNSCDStatus = await settings.get("nscd");

                let currentDisabledAuth = false;
                await settings.setSettings("general", data, {
                    check: {
                        key: "disableAuth",
                        refuse: (stored) => {
                            currentDisabledAuth = Boolean(stored);
                            return data.disableAuth && !currentDisabledAuth && !needsPassword
                                ? new Error("Incorrect current password")
                                : null;
                        },
                    },
                    // Log out all clients if enabling auth
                    // GHSA-23q2-5gf8-gjpp
                    onStored: () => {
                        if (currentDisabledAuth && data.disableAuth !== undefined && !data.disableAuth) {
                            server.automaticLoginChanges += 1;
                            disconnectOtherClients(userID);
                        }
                    },
                });

                // Also need to apply timezone globally
                if (data.serverTimezone) {
                    server.timezone = data.serverTimezone;
                }
                const informed = await server.applyTimezoneChange();

                // If Chrome Executable is changed, need to reset the browser
                if (data.chromeExecutable !== undefined && previousChromeExecutable !== data.chromeExecutable) {
                    log.info("settings", "Chrome executable is changed. Resetting Chrome...");
                    await server.getLoadedMonitorType("real-browser")?.resetChrome();
                }

                // Update nscd status
                if (data.nscd !== undefined && previousNSCDStatus !== data.nscd) {
                    if (data.nscd) {
                        await server.startNSCDServices();
                    } else {
                        await server.stopNSCDServices();
                    }
                }

                callback({
                    ok: true,
                    msg: "Saved.",
                    msgi18n: true,
                });

                await sendInfo(server, settings, versionChecker, socket);
                if (userID === null || !informed.has(userID)) {
                    await server.sendMaintenanceList({ userID });
                }
            } catch (e) {
                callback({
                    ok: false,
                    msg: (e as SettingsError).message,
                });
            }
        }
    );

    // Add or Edit
    socket.on(
        "addNotification",
        async (
            notification: Record<string, unknown> & { name: string },
            notificationID: number | null,
            callback: SettingsAck
        ) => {
            try {
                checkLogin(socket);
                const { userID } = socket;

                const input = toNotificationInput(notification);
                const applyExisting = Boolean(notification.applyExisting);
                const id = await runtime.runPromise(
                    NotificationRepository.use((notifications) =>
                        notificationID
                            ? notifications.change(notificationID, input, applyExisting, userID)
                            : notifications.add(input, applyExisting, userID)
                    )
                );
                await sendNotificationList(runtime, io, { userID });
                if (applyExisting) {
                    await server.sendMonitorList({ userID });
                }

                callback({
                    ok: true,
                    msg: "Saved.",
                    msgi18n: true,
                    id,
                });
            } catch (e) {
                callback({
                    ok: false,
                    msg: (e as SettingsError).message,
                });
            }
        }
    );

    socket.on("deleteNotification", async (notificationID: number, callback: SettingsAck) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await runtime.runPromise(
                NotificationRepository.use((notifications) => notifications.delete(notificationID, userID))
            );
            await sendNotificationList(runtime, io, { userID });

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as SettingsError).message,
            });
        }
    });

    socket.on(
        "testNotification",
        async (notification: Record<string, unknown> & { name: string }, callback: SettingsAck) => {
            try {
                checkLogin(socket);

                let msg = await Notification.send(
                    notificationProviderRegistry,
                    notification,
                    notification.name + " Testing"
                );

                callback({
                    ok: true,
                    msg,
                });
            } catch (e) {
                log.error("server", e);

                callback({
                    ok: false,
                    msg: (e as SettingsError).message,
                });
            }
        }
    );

    socket.on("checkApprise", async (callback: (installed: boolean) => void) => {
        try {
            checkLogin(socket);
            callback(await Notification.checkApprise());
        } catch (e) {
            callback(false);
        }
    });

    socket.on("getWebpushVapidPublicKey", async (callback: SettingsAck) => {
        try {
            checkLogin(socket);
            const publicVapidKey = await getWebpushVapidPublicKey(settings);

            callback({
                ok: true,
                msg: publicVapidKey,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: (e as SettingsError).message,
            });
        }
    });
}
