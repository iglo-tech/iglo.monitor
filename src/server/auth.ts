// @ts-nocheck

/**
 * Login to web app
 * @param {string} username Username to login with
 * @param {string} password Password to login with
 * @returns {Promise<(Model|null)>} User or null if login failed
 */
import User from "@/server/model/user";
import passwordHash from "@/server/password-hash";

export async function login(store, username, password) {
    if (typeof username !== "string" || typeof password !== "string") {
        return null;
    }

    let user = await store.findOne("user", "TRIM(username) = ? AND active = 1 ", [username.trim()]);

    if (user && (await passwordHash.verify(password, user.password))) {
        // Upgrade legacy or non-native password hashes after successful login.
        if (passwordHash.needRehash(user.password)) {
            const upgraded = await passwordHash.generate(password);
            if (!(await User.replacePassword(store, user.id, user.password, upgraded))) {
                // A password change or another login was faster, so check the password against the new hash.
                return login(store, username, password);
            }
            user.password = upgraded;
        }
        return user;
    }

    return null;
}
