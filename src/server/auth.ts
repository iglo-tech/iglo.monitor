// @ts-nocheck

/**
 * Login to web app
 * @param {string} username Username to login with
 * @param {string} password Password to login with
 * @returns {Promise<(Model|null)>} User or null if login failed
 */
import passwordHash from "@/server/password-hash";

export async function login(store, username, password) {
    if (typeof username !== "string" || typeof password !== "string") {
        return null;
    }

    let user = await store.findOne("user", "TRIM(username) = ? AND active = 1 ", [username.trim()]);

    if (user && (await passwordHash.verify(password, user.password))) {
        // Upgrade legacy or non-native password hashes after successful login.
        if (passwordHash.needRehash(user.password)) {
            await store.exec("UPDATE `user` SET password = ? WHERE id = ? ", [
                await passwordHash.generate(password),
                user.id,
            ]);
        }
        return user;
    }

    return null;
}
