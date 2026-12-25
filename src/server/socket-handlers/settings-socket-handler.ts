import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { changePassword, confirmPassword } from "@/server/auth";
import type { createVersionChecker } from "@/server/check-version";
import { sendInfo } from "@/server/client";
import { readForm } from "@/server/client-form";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { log } from "@/server/logger";
import { passwordStrength } from "@/server/password-strength";
import type { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import type { AuthLimits, ServerBusy } from "@/server/services/auth-limits";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { SettingsSaves } from "@/server/services/settings-saves";
import type { Sqlite, SqliteError } from "@/server/services/sqlite";
import type { Settings } from "@/server/settings";
import { legacyRequest, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type SettingsSocket = Parameters<typeof onRequest>[1] & {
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
    runtime: SessionRuntime<AccountRepository | AuthLimits | SessionRepository | SettingsSaves | Sqlite>,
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

    /**
     * Refuses to continue if the client logged out or changed its account since the event began, also in another tab.
     * A client that only lost its connection goes on.
     */
    const checkSameLogin = Effect.fnUntraced(function* (
        userID: number,
        sessionID: string | null
    ): Effect.fn.Return<void, RequestRefused | SqliteError, SessionRepository> {
        // A client that was logged in automatically has no session.
        const isEnded = sessionID && !(yield* SessionRepository.use((sessions) => sessions.has(sessionID, userID)));
        if (isEnded || socket.userID !== userID) {
            return yield* new RequestRefused({ message: "You are not logged in." });
        }
    });

    onRequest(
        runtime,
        socket,
        {
            event: "changePassword",
            args: PasswordChange,
            refusal: ({ message, msgi18n = false }) => ({ ok: false, msg: message, msgi18n }),
        },
        Effect.fnUntraced(function* (userID, [{ newPassword, currentPassword }]) {
            const { sessionID } = socket;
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
                const checked = yield* confirmPassword(userID, currentPassword);
                yield* checkSameLogin(userID, sessionID);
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

    const save = Effect.fnUntraced(
        function* (
            userID: number,
            sessionID: string | null,
            sent: unknown,
            currentPassword: unknown,
            checkTurn: Effect.Effect<void, ServerBusy>
        ) {
            const data = yield* Effect.flatMap(readForm(sent), (form) => decodeValues(form)).pipe(
                Effect.catchTag("SchemaError", () => new RequestRefused({ message: "Invalid arguments." }))
            );
            const timezone = data.serverTimezone ? String(data.serverTimezone) : undefined;
            // Only turning authentication off needs the password.
            const needsPassword =
                !(yield* legacyRequest(() => settings.get("disableAuth"))) && Boolean(data.disableAuth);
            if (needsPassword) {
                yield* confirmPassword(userID, currentPassword);
            }
            // A refused request must not change anything, so check this before the first effect.
            if (timezone !== undefined) {
                yield* legacyRequest(() => server.checkTimezone(timezone));
            }

            const previousChromeExecutable = yield* legacyRequest(() => settings.get("chromeExecutable"));
            const previousNSCDStatus = yield* legacyRequest(() => settings.get("nscd"));

            if (needsPassword) {
                yield* checkSameLogin(userID, sessionID);
            }
            yield* checkTurn;
            let wasDisabled = false;
            yield* legacyRequest(() =>
                settings.setSettings("general", data, {
                    check: {
                        key: "disableAuth",
                        refuse: (stored) => {
                            wasDisabled = Boolean(stored);
                            return data.disableAuth && !wasDisabled && !needsPassword
                                ? new Error(incorrectPassword)
                                : null;
                        },
                    },
                    // Turning authentication on ends the automatic logins.
                    // GHSA-23q2-5gf8-gjpp
                    onStored: () => {
                        if (wasDisabled && data.disableAuth !== undefined && !data.disableAuth) {
                            server.automaticLoginChanges += 1;
                            disconnectOtherClients(userID);
                        }
                    },
                })
            );

            if (timezone !== undefined) {
                server.timezone = timezone;
            }
            const informed = yield* legacyRequest<ReadonlySet<number>>(() => server.applyTimezoneChange());

            if (data.chromeExecutable !== undefined && previousChromeExecutable !== data.chromeExecutable) {
                yield* Effect.logInfo("Chrome executable is changed. Resetting Chrome...");
                yield* legacyRequest(() => server.getLoadedMonitorType("real-browser")?.resetChrome());
            }

            if (data.nscd !== undefined && previousNSCDStatus !== data.nscd) {
                yield* legacyRequest(() => (data.nscd ? server.startNSCDServices() : server.stopNSCDServices()));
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
            afterReply: Effect.fnUntraced(function* (userID, _args, { hasMaintenanceList }) {
                yield* legacyRequest(() => sendInfo(server, settings, versionChecker, socket));
                if (!hasMaintenanceList) {
                    yield* legacyRequest(() => server.sendMaintenanceList({ userID }));
                }
            }),
        },
        (userID, [sent, currentPassword]) => {
            const { sessionID } = socket;
            return SettingsSaves.use((saves) =>
                saves.inTurn((checkTurn) => save(userID, sessionID, sent, currentPassword, checkTurn))
            );
        }
    );
}
