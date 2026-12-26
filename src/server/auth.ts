import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { shake256, SHAKE256_LENGTH } from "@/server/hash";
import jwt from "@/server/jwt";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { AuthLimits } from "@/server/services/auth-limits";
import type { ClientLogin, ServerBusy, TooManyAttempts } from "@/server/services/auth-limits";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { RequestRefused } from "@/server/socket-session";

/** A token that logs nobody in. The message is for the log only. */
export class TokenRefused extends Schema.TaggedError<TokenRefused>()("TokenRefused", { message: Schema.String }) {}

/** What a token says about its session. A token of an old version has less in it. */
const Claims = Schema.Struct({
    username: Schema.optionalKey(Schema.Unknown),
    h: Schema.optionalKey(Schema.Unknown),
    sid: Schema.optionalKey(Schema.Unknown),
});
const decodeClaims = Schema.decodeUnknownEffect(Claims);

/** Without a stored hash it does the same work and matches nothing. */
const matches = (password: string, account: Account | undefined) =>
    Effect.map(
        passwordHash.verify(password, account?.password ?? passwordHash.placeholder),
        (isMatch) => isMatch && typeof account?.password === "string"
    );
const hashOf = (password: string) => Effect.promise(() => passwordHash.generate(password));

/** A password change makes the token invalid. */
const signToken = (
    { username, password }: Pick<Account, "username" | "password">,
    sessionID: string,
    jwtSecret: string | null
) => jwt.sign({ username, h: shake256(password, SHAKE256_LENGTH), sid: sessionID }, jwtSecret);

/** The client closed its connection before the check of its password was done. */
export class ClientLeft extends Schema.TaggedError<ClientLeft>()("ClientLeft", {}) {}

/** The active account with this name and password, if there is one. `hasLeft` ends when the client leaves. */
export const login = Effect.fn("login")(function* (
    username: unknown,
    password: unknown,
    hasLeft: Effect.Effect<void>
): Effect.fn.Return<Account | undefined, ClientLeft | ServerBusy | SqliteError, AccountRepository | AuthLimits> {
    if (typeof username !== "string" || typeof password !== "string") {
        return undefined;
    }

    const accounts = yield* AccountRepository;
    const { inLoginTurn } = yield* AuthLimits;
    const user = yield* inLoginTurn(
        Effect.gen(function* () {
            const found = yield* accounts.findActiveByTypedName(username);
            return (yield* matches(password, found)) ? found : undefined;
        }),
        Effect.andThen(hasLeft, Effect.fail(new ClientLeft()))
    );
    if (user === undefined) {
        return undefined;
    }
    if (!passwordHash.needRehash(user.password)) {
        return user;
    }

    // An old hash is replaced after a login. If a password change or another login was faster, the password is checked
    // against the new hash.
    const hash = yield* hashOf(password);
    return (yield* accounts.replacePassword(user.id, user.password, hash))
        ? { ...user, password: hash }
        : yield* login(username, password, hasLeft);
});

/** Checks the password of a logged-in user again. */
export const checkPassword = Effect.fn("checkPassword")(function* (
    userID: number | null,
    password: unknown
): Effect.fn.Return<Account, RequestRefused | SqliteError, AccountRepository | AuthLimits> {
    if (typeof password !== "string") {
        return yield* new RequestRefused({ message: "Wrong data type?" });
    }
    const { inAccountTurn } = yield* AuthLimits;
    const user = yield* inAccountTurn(
        Effect.gen(function* () {
            const found = yield* AccountRepository.use((accounts) => accounts.findActive(userID));
            return (yield* matches(password, found)) ? found : undefined;
        })
    ).pipe(Effect.catchTag("ServerBusy", ({ message }) => Effect.fail(new RequestRefused({ message }))));
    if (user === undefined) {
        return yield* new RequestRefused({ message: "Incorrect current password" });
    }
    return user;
});

/** Like `checkPassword`, but a wrong password counts as an attempt of the client. A correct one ends the penalty. */
export const confirmPassword = Effect.fn("confirmPassword")(function* (
    login: ClientLogin,
    password: unknown
): Effect.fn.Return<Account, RequestRefused | TooManyAttempts | SqliteError, AccountRepository | AuthLimits> {
    const limits = yield* AuthLimits;
    yield* limits.tryClient(login);
    const account = yield* checkPassword(login.userID, password);
    yield* limits.forgetClient(login);
    return account;
});

/**
 * Refuses to continue if the client logged out or changed its account since the event began, also in another tab. A
 * client that only lost its connection goes on.
 */
export const checkSameLogin = Effect.fn("checkSameLogin")(function* (
    socket: { readonly userID?: number | null },
    { userID, sessionID }: ClientLogin
): Effect.fn.Return<void, RequestRefused | SqliteError, SessionRepository> {
    const isEnded =
        sessionID !== null && !(yield* SessionRepository.use((sessions) => sessions.has(sessionID, userID)));
    if (isEnded || socket.userID !== userID) {
        return yield* new RequestRefused({ message: "You are not logged in." });
    }
});

/** The client that changes its password. */
interface PasswordChanger {
    /** Whether it is still connected and logged in to the account. */
    isPresent(): boolean;
    /** Runs in one step with the commit. */
    startSession(sessionID: string): void;
}

/**
 * Changes the password, ends every session of the account and starts a new one for the client, or changes nothing.
 * A client that has left meanwhile gets no new session.
 * @returns The token of the new session, if there is one, or null if the stored password changed since `user` was read
 */
export const changePassword = Effect.fn("changePassword")(function* (
    user: Account,
    newPassword: string,
    jwtSecret: string | null,
    client: PasswordChanger
) {
    const sqlite = yield* Sqlite;
    const accounts = yield* AccountRepository;
    const sessions = yield* SessionRepository;
    const hash = yield* hashOf(newPassword);

    return yield* sqlite.transaction(
        Effect.gen(function* (): Effect.fn.Return<{ token?: string } | null, SqliteError> {
            if (!(yield* accounts.replacePassword(user.id, user.password, hash))) {
                return null;
            }
            yield* sessions.endAll(user.id);
            if (!client.isPresent()) {
                return {};
            }
            const sessionID = yield* sessions.start(user.id);
            yield* sqlite.afterCommit(() => client.startSession(sessionID));
            return { token: signToken({ ...user, password: hash }, sessionID, jwtSecret) };
        })
    );
});

/** Starts a session of an account and signs its token. */
export const createSession = (user: Pick<Account, "id" | "username" | "password">, jwtSecret: string | null) =>
    Effect.map(
        SessionRepository.use((sessions) => sessions.start(user.id)),
        (id) => ({ id, token: signToken(user, id, jwtSecret) })
    );

const decodeSessionID = Schema.decodeUnknownOption(Schema.Struct({ sid: Schema.NonEmptyString }));

/**
 * The ID of the session in a login token that this server signed, without a look at the database: the session can have
 * ended. The server signs other things with the same secret, but nothing else that has a session.
 */
export function sessionOfToken(token: unknown, jwtSecret: string | null) {
    if (typeof token !== "string" || jwtSecret === null) {
        return undefined;
    }
    const payload = Result.getSuccess(jwt.verify(token, jwtSecret));
    return Option.getOrUndefined(Option.flatMap(payload, decodeSessionID))?.sid;
}

/** Finds the session of a token. There is no account in the result if it is disabled or deleted. */
export const findSession = Effect.fn("findSession")(function* (token: unknown, jwtSecret: string | null) {
    if (typeof token !== "string") {
        return yield* new TokenRefused({ message: "The token is not a text" });
    }
    const payload = yield* Effect.mapError(
        Effect.fromResult(jwt.verify(token, jwtSecret)),
        () => new TokenRefused({ message: "The token is malformed, or this server did not sign it" })
    );
    const { username, h, sid } = yield* Effect.mapError(
        decodeClaims(payload),
        () => new TokenRefused({ message: "The token belongs to no login" })
    );
    yield* Effect.logInfo(`Username from JWT: ${String(username)}`);

    const user = yield* AccountRepository.use((accounts) => accounts.findActiveByName(username));
    if (user === undefined) {
        return { username };
    }
    if (h !== shake256(user.password, SHAKE256_LENGTH)) {
        return yield* new TokenRefused({ message: "The token is invalid due to password change or old token" });
    }
    if (typeof sid !== "string" || !(yield* SessionRepository.use((sessions) => sessions.has(sid, user.id)))) {
        return yield* new TokenRefused({ message: "The session has been revoked" });
    }
    return { username, user, sessionID: sid };
});
