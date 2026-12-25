import type { RepositoryRuntime } from "@/server/app-runtime";
import passwordHash from "@/server/password-hash";
import { AccountRepository } from "@/server/repositories/accounts";

/**
 * Checks the password of a logged-in user again.
 * @param userID ID of the user, read from the socket right after its login check
 */
export const doubleCheckPassword = async (
    runtime: RepositoryRuntime,
    userID: number | null,
    currentPassword: unknown
) => {
    if (typeof currentPassword !== "string") {
        throw new Error("Wrong data type?");
    }

    const user = await runtime.runPromise(AccountRepository.use((accounts) => accounts.findActive(userID)));

    if (!user || !(await passwordHash.verify(currentPassword, user.password))) {
        throw new Error("Incorrect current password");
    }

    return user;
};
