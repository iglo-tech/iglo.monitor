import * as Effect from "effect/Effect";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { shake256, SHAKE256_LENGTH } from "@/server/hash";
import jwt from "@/server/jwt";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { Sqlite } from "@/server/services/sqlite";

/** The active account with this name and password, or null. */
export async function login(runtime: RepositoryRuntime, username: unknown, password: unknown): Promise<Account | null> {
    if (typeof username !== "string" || typeof password !== "string") {
        return null;
    }

    const user = await runtime.runPromise(
        AccountRepository.use((accounts) => accounts.findActiveByTypedName(username))
    );
    if (!user || !(await passwordHash.verify(password, user.password))) {
        return null;
    }

    // Upgrade legacy or non-native password hashes after successful login.
    if (passwordHash.needRehash(user.password)) {
        // If a password change or another login was faster, the password is checked against the new hash.
        return (await rehashPassword(runtime, user, password)) ?? login(runtime, username, password);
    }
    return user;
}

/**
 * Stores a new hash of the same password, unless the stored one changed since `user` was read.
 * @returns The account with the new hash, or null
 */
async function rehashPassword(runtime: RepositoryRuntime, user: Account, password: string): Promise<Account | null> {
    const hash = await passwordHash.generate(password);
    const changed = await runtime.runPromise(
        AccountRepository.use((accounts) => accounts.replacePassword(user.id, user.password, hash))
    );
    return changed ? { ...user, password: hash } : null;
}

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
export async function changePassword(
    runtime: RepositoryRuntime,
    user: Account,
    newPassword: string,
    jwtSecret: string | null,
    client: PasswordChanger
): Promise<{ token?: string } | null> {
    const hash = await passwordHash.generate(newPassword);
    return runtime.runPromise(
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const accounts = yield* AccountRepository;
            const sessions = yield* SessionRepository;

            return yield* sqlite.transaction(
                Effect.gen(function* () {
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
        })
    );
}

/** A password change makes the token invalid. */
const signToken = (
    { username, password }: Pick<Account, "username" | "password">,
    sessionID: string,
    jwtSecret: string | null
): string => jwt.sign({ username, h: shake256(password, SHAKE256_LENGTH), sid: sessionID }, jwtSecret);

/** Starts a session of an account and signs its token. */
export async function createSession(
    runtime: RepositoryRuntime,
    user: Pick<Account, "id" | "username" | "password">,
    jwtSecret: string | null
) {
    const id = await runtime.runPromise(SessionRepository.use((sessions) => sessions.start(user.id)));
    return { id, token: signToken(user, id, jwtSecret) };
}
