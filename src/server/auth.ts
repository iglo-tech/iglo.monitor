import type { RepositoryRuntime } from "@/server/app-runtime";
import { shake256, SHAKE256_LENGTH } from "@/server/hash";
import jwt from "@/server/jwt";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";
import type { Account } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";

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
        return (await changePassword(runtime, user, password)) ?? login(runtime, username, password);
    }
    return user;
}

/**
 * Changes the password, unless the stored one changed since `user` was read.
 * @returns The account with the new hash, or null
 */
export async function changePassword(
    runtime: RepositoryRuntime,
    user: Account,
    newPassword: string
): Promise<Account | null> {
    const hash = await passwordHash.generate(newPassword);
    const changed = await runtime.runPromise(
        AccountRepository.use((accounts) => accounts.replacePassword(user.id, user.password, hash))
    );
    return changed ? { ...user, password: hash } : null;
}

/** Starts a session of an account and signs its token. A password change makes the token invalid. */
export async function createSession(
    runtime: RepositoryRuntime,
    user: Pick<Account, "id" | "username" | "password">,
    jwtSecret: string | null
) {
    const id = await runtime.runPromise(SessionRepository.use((sessions) => sessions.start(user.id)));
    const token = jwt.sign(
        { username: user.username, h: shake256(user.password, SHAKE256_LENGTH), sid: id },
        jwtSecret
    );
    return { id, token };
}
