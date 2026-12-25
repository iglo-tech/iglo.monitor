import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { Account } from "@/server/repositories/accounts";
import { AccountRepository } from "@/server/repositories/accounts";
import { checkPassword } from "@/server/auth";
import { AuthLimits } from "@/server/services/auth-limits";
import type { TooManyAttempts } from "@/server/services/auth-limits";
import { logModule } from "@/server/services/logging";
import type { SqliteError } from "@/server/services/sqlite";
import { checkSameClient, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";
import { encodeSecretForUri, verify as verifyTotp } from "@/server/totp";
import { genSecret } from "@/util/random";

/** The setup of two-factor authentication that a client has begun. */
interface TwoFactorState {
    pendingTwoFASecret: string | null;
    twoFAVerified: boolean;
    twoFAVerifiedSecret: string | null;
}

export type TwoFactorSocket = Parameters<typeof onRequest>[1] &
    TwoFactorState & { readonly connected: boolean; sessionID: string | null };

/** `checkPassword` says what is wrong with a password that is not a text. */
const PasswordArgument = Schema.Tuple([Schema.Unknown]);
const TokenArguments = Schema.Tuple([Schema.Unknown, Schema.Unknown]);

export function clearTwoFAState(socket: TwoFactorState) {
    socket.pendingTwoFASecret = null;
    socket.twoFAVerified = false;
    socket.twoFAVerifiedSecret = null;
}

/** Whether a code is valid for a secret now and was not the last one that the account used. It then counts as used. */
export const consumeToken = Effect.fnUntraced(function* (userID: number, token: unknown, secret: unknown) {
    const now = yield* Clock.currentTimeMillis;
    return (
        typeof token === "string" &&
        typeof secret === "string" &&
        verifyTotp(token, secret, now) &&
        (yield* AccountRepository.use((accounts) => accounts.consumeToken(userID, token)))
    );
});

/** Turns two-factor authentication on and off. Every step needs the password again. */
export function twoFactorSocketHandler(
    socket: TwoFactorSocket,
    runtime: SessionRuntime<AccountRepository | AuthLimits>,
    server: { getClientIP(client: TwoFactorSocket): Promise<string> }
): void {
    const loginOf = (userID: number) => ({ userID, sessionID: socket.sessionID || null });
    /** Ends the penalty of the client. */
    const succeed = (userID: number) => AuthLimits.use((limits) => limits.forgetClient(loginOf(userID)));

    const confirm = Effect.fnUntraced(function* (
        userID: number,
        password: unknown
    ): Effect.fn.Return<Account, RequestRefused | TooManyAttempts | SqliteError, AccountRepository | AuthLimits> {
        yield* AuthLimits.use((limits) => limits.tryClient(loginOf(userID)));
        const account = yield* checkPassword(userID, password);
        yield* checkSameClient(socket, userID);
        return account;
    });

    /** Logs with the address of the client whether the change was made. */
    const logged = <E extends { readonly _tag: string }, R>(
        change: Effect.Effect<unknown, E, R>,
        { done, failed }: { done: string; failed: string }
    ) =>
        Effect.gen(function* () {
            const address = yield* Effect.promise(() => server.getClientIP(socket));
            yield* change.pipe(
                Effect.tapError((error) =>
                    error._tag === "TooManyAttempts" ? Effect.void : Effect.logError(`${failed} IP=${address}`)
                )
            );
            yield* Effect.logInfo(`${done} IP=${address}`);
        }).pipe(Effect.annotateLogs(logModule("auth")));

    onRequest(
        runtime,
        socket,
        { event: "prepare2FA", args: PasswordArgument },
        Effect.fnUntraced(function* (userID, [password]) {
            const { username } = yield* confirm(userID, password);
            const secret = genSecret();
            socket.pendingTwoFASecret = secret;
            socket.twoFAVerified = false;
            socket.twoFAVerifiedSecret = null;
            if (!(yield* AccountRepository.use((accounts) => accounts.prepareTwoFactor(userID, secret)))) {
                clearTwoFAState(socket);
                return { ok: false, msg: "2faAlreadyEnabled", msgi18n: true };
            }
            yield* succeed(userID);
            const uri = `otpauth://totp/iglo.monitor:${String(username)}?secret=${encodeSecretForUri(secret)}`;
            return { uri };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "verifyToken", args: TokenArguments },
        Effect.fnUntraced(function* (userID, [token, password]) {
            yield* confirm(userID, password);
            const secret = socket.pendingTwoFASecret;
            if (secret === null) {
                return yield* new RequestRefused({ message: "Prepare 2FA before verifying a token" });
            }
            if (!(yield* consumeToken(userID, token, secret))) {
                return { ok: false, msg: "authInvalidToken", msgi18n: true, valid: false };
            }
            yield* checkSameClient(socket, userID);
            yield* succeed(userID);
            socket.twoFAVerified = true;
            socket.twoFAVerifiedSecret = secret;
            return { valid: true };
        })
    );

    const enable = Effect.fnUntraced(function* (
        userID: number,
        password: unknown
    ): Effect.fn.Return<void, RequestRefused | TooManyAttempts | SqliteError, AccountRepository | AuthLimits> {
        yield* confirm(userID, password);
        const secret = socket.twoFAVerifiedSecret;
        if (secret === null || !socket.twoFAVerified || secret !== socket.pendingTwoFASecret) {
            return yield* new RequestRefused({ message: "Verify the 2FA token before enabling 2FA" });
        }
        clearTwoFAState(socket);
        if (!(yield* AccountRepository.use((accounts) => accounts.enableTwoFactor(userID, secret)))) {
            return yield* new RequestRefused({
                message: "2FA setup changed. Prepare a new token before enabling 2FA",
            });
        }
        yield* succeed(userID);
    });

    const disable = Effect.fnUntraced(function* (userID: number, password: unknown) {
        yield* confirm(userID, password);
        clearTwoFAState(socket);
        yield* AccountRepository.use((accounts) => accounts.disableTwoFactor(userID));
        yield* succeed(userID);
    });

    onRequest(runtime, socket, { event: "save2FA", args: PasswordArgument }, (userID, [password]) =>
        logged(enable(userID, password), { done: "Saved 2FA token.", failed: "Error changing 2FA token." }).pipe(
            Effect.as({ msg: "2faEnabled", msgi18n: true })
        )
    );

    onRequest(runtime, socket, { event: "disable2FA", args: PasswordArgument }, (userID, [password]) =>
        logged(disable(userID, password), { done: "Disabled 2FA token.", failed: "Error disabling 2FA token." }).pipe(
            Effect.as({ msg: "2faDisabled", msgi18n: true })
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "twoFAStatus", args: NoArguments },
        Effect.fnUntraced(function* (userID) {
            const account = yield* AccountRepository.use((accounts) => accounts.findActive(userID));
            if (account === undefined) {
                return yield* new RequestRefused({ message: "You are not logged in." });
            }
            return { status: account.twofa_status === 1 };
        })
    );
}
