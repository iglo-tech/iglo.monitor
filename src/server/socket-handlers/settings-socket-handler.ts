import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { changePassword, checkSameLogin, confirmPassword } from "@/server/auth";
import type { createVersionChecker } from "@/server/check-version";
import { sendInfo, sendMaintenanceList } from "@/server/client";
import type { ServerInfo } from "@/server/client";
import { readForm } from "@/server/client-form";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { log } from "@/server/logger";
import { passwordStrength } from "@/server/password-strength";
import type { AccountRepository } from "@/server/repositories/accounts";
import type { SessionRepository } from "@/server/repositories/sessions";
import type { AuthLimits, ClientLogin } from "@/server/services/auth-limits";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import type { Maintenances } from "@/server/services/maintenances";
import { SettingsSaves } from "@/server/services/settings-saves";
import type { Sqlite } from "@/server/services/sqlite";
import type { Settings } from "@/server/settings";
import { legacyRequest, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type SettingsSocket = Parameters<typeof onRequest>[1] & {
    emit(event: string, info: ServerInfo): void;
    readonly id: string;
    userID: number | null;
    sessionID: string | null;
    readonly connected: boolean;
};

type SettingsServer = Omit<IgloMonitorServer, "getLoadedMonitorType"> & {
    getLoadedMonitorType(type: "real-browser"): { resetChrome(): Promise<void> } | null | undefined;
};

/** `confirmPassword` says what is wrong with a current password that is not a text. */
const PasswordChange = Schema.Tuple([
    Schema.Struct({
        newPassword: Schema.optionalKey(Schema.Unknown),
        currentPassword: Schema.optionalKey(Schema.Unknown),
    }),
]);
const SettingsArguments = Schema.Tuple([Schema.Unknown, Schema.Unknown]);
const decodeValues = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json));

const incorrectPassword = "Incorrect current password";

/** The settings of the server, and the password of an account. */
export function settingsSocketHandler(
    socket: SettingsSocket,
    runtime: SessionRuntime<AccountRepository | AuthLimits | Maintenances | SessionRepository | SettingsSaves | Sqlite>,
    io: Parameters<typeof sendMaintenanceList>[0],
    server: SettingsServer,
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>
): void {
    /** For after a change that is stored, so a failure must not make it look refused. */
    const disconnectOtherClients = (userID: number) => {
        try {
            server.disconnectAllSocketClients(userID, socket.id);
        } catch (error) {
            log.error("settings", `The other clients are still connected: ${errorMessage(error)}`);
        }
    };

    /** Who sends an event, when it arrives. A client that was logged in automatically has no session. */
    const loginOf = (userID: number): ClientLogin => ({ userID, sessionID: socket.sessionID || null });

    onRequest(
        runtime,
        socket,
        {
            event: "changePassword",
            args: PasswordChange,
            refusal: ({ message, msgi18n = false }) => ({ ok: false, msg: message, msgi18n }),
        },
        Effect.fnUntraced(function* (userID, [{ newPassword, currentPassword }]) {
            const login = loginOf(userID);
            if (typeof newPassword !== "string" || newPassword === "") {
                return yield* new RequestRefused({ message: "Invalid new password" });
            }
            if (passwordStrength(newPassword).value === "Too weak") {
                return yield* new RequestRefused({ message: "passwordTooWeak", msgi18n: true });
            }

            const client = {
                // A client that has left must not get a new login for the account.
                isPresent: () => socket.connected && socket.userID === userID,
                startSession: (id: string) => {
                    socket.sessionID = id;
                },
            };
            const tryChange = Effect.gen(function* () {
                const checked = yield* confirmPassword(login, currentPassword);
                yield* checkSameLogin(socket, login);
                return yield* changePassword(checked, newPassword, server.jwtSecret, client);
            });
            let changed = yield* tryChange;
            // The stored hash changed meanwhile. The current password is checked against the new one.
            while (changed === null) {
                changed = yield* tryChange;
            }
            yield* Effect.sync(() => disconnectOtherClients(userID));
            return { ...changed, msg: "successAuthChangePassword", msgi18n: true };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "getSettings", args: NoArguments },
        Effect.fnUntraced(function* () {
            const data = yield* legacyRequest(() => settings.getSettings("general"));
            return {
                data: data.serverTimezone
                    ? data
                    : { ...data, serverTimezone: yield* legacyRequest<string>(() => server.getTimezone()) },
            };
        })
    );

    /** Checks the settings and stores them. It changes nothing if it refuses them. */
    const store = Effect.fnUntraced(function* (
        login: ClientLogin,
        isAutomaticLoginOver: (isLoginDisabled: boolean) => boolean,
        sent: unknown,
        currentPassword: unknown
    ) {
        const data = yield* Effect.flatMap(readForm(sent), (form) => decodeValues(form)).pipe(
            Effect.catchTag("SchemaError", () => new RequestRefused({ message: "Invalid arguments." }))
        );
        // Only turning authentication off needs the password.
        const needsPassword = !(yield* legacyRequest(() => settings.get("disableAuth"))) && Boolean(data.disableAuth);
        if (needsPassword) {
            yield* confirmPassword(login, currentPassword);
        }
        if (data.serverTimezone && typeof data.serverTimezone !== "string") {
            return yield* new RequestRefused({ message: "Invalid timezone" });
        }
        const timezone =
            typeof data.serverTimezone === "string" && data.serverTimezone ? data.serverTimezone : undefined;
        // A refused request must not change anything, so this comes before the store.
        if (timezone !== undefined) {
            yield* legacyRequest(() => server.checkTimezone(timezone));
        }
        const previousChromeExecutable = yield* legacyRequest(() => settings.get("chromeExecutable"));
        const previousNSCDStatus = yield* legacyRequest(() => settings.get("nscd"));

        yield* checkSameLogin(socket, login);
        let wasDisabled = false;
        yield* legacyRequest(() =>
            settings.setSettings("general", data, {
                check: {
                    key: "disableAuth",
                    refuse: (stored) => {
                        wasDisabled = Boolean(stored);
                        // Turning authentication off is also refused if the client logged out in this moment.
                        if ((needsPassword && socket.userID !== login.userID) || isAutomaticLoginOver(wasDisabled)) {
                            return new Error("You are not logged in.");
                        }
                        return data.disableAuth && !wasDisabled && !needsPassword ? new Error(incorrectPassword) : null;
                    },
                },
                // Turning authentication on ends the automatic logins.
                // GHSA-23q2-5gf8-gjpp
                onStored: () => {
                    if (wasDisabled && data.disableAuth !== undefined && !data.disableAuth) {
                        server.automaticLoginChanges += 1;
                        disconnectOtherClients(login.userID);
                    }
                },
            })
        );
        if (timezone !== undefined) {
            server.timezone = timezone;
        }
        return {
            newChromeExecutable:
                data.chromeExecutable !== undefined && previousChromeExecutable !== data.chromeExecutable,
            isNSCDChanged: data.nscd !== undefined && previousNSCDStatus !== data.nscd,
        };
    });

    const save = Effect.fnUntraced(
        function* (userID: number, sent: unknown, currentPassword: unknown) {
            const login = loginOf(userID);
            const { automaticLoginChanges } = server;
            const isAutomaticLoginOver = (isLoginDisabled: boolean) =>
                login.sessionID === null &&
                !socket.connected &&
                (!isLoginDisabled || server.automaticLoginChanges !== automaticLoginChanges);
            const saves = yield* SettingsSaves;
            const { newChromeExecutable, isNSCDChanged } = yield* saves.inTurn(
                store(login, isAutomaticLoginOver, sent, currentPassword)
            );

            const informed = yield* legacyRequest<ReadonlySet<number>>(() => server.applyTimezoneChange());
            if (newChromeExecutable) {
                yield* Effect.logInfo("Chrome executable is changed. Resetting Chrome...");
                yield* legacyRequest(() => server.getLoadedMonitorType("real-browser")?.resetChrome());
            }
            if (isNSCDChanged) {
                yield* saves.inServiceTurn(
                    Effect.flatMap(
                        legacyRequest(() => settings.get("nscd")),
                        (isEnabled) =>
                            legacyRequest(() => (isEnabled ? server.startNSCDServices() : server.stopNSCDServices()))
                    )
                );
            }
            return { hasMaintenanceList: informed.has(userID) };
        },
        Effect.annotateLogs(logModule("settings"))
    );

    onRequest(
        runtime,
        socket,
        {
            event: "setSettings",
            args: SettingsArguments,
            answer: () => ({ ok: true, msg: "Saved.", msgi18n: true }),
            afterReply: Effect.fnUntraced(function* (
                userID: number,
                _args: unknown,
                { hasMaintenanceList }: { readonly hasMaintenanceList: boolean }
            ) {
                yield* sendInfo(server, settings, versionChecker, socket);
                if (!hasMaintenanceList) {
                    yield* sendMaintenanceList(io, userID);
                }
            }),
        },
        (userID, [sent, currentPassword]) => save(userID, sent, currentPassword)
    );
}
