// @ts-nocheck

/**
 * Handlers for API keys
 * @param {Socket} socket Socket.io instance
 * @returns {void}
 */
import APIKey from "@/server/model/api_key";
import passwordHash from "@/server/password-hash";
import { checkLogin, checkSameClient } from "@/server/socket-auth";
import { log } from "@/server/logger";
import { sendAPIKeyList } from "@/server/client";

type APIKeySocket = {
    userID: number | null;
    connected: boolean;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

/** Refuses a key that is missing or of another account, and corrects the list of the client that asked. */
async function checkKeyOwner(store, io, keyID: number, userID: number | null) {
    if (!(await store.getCell("SELECT 1 FROM api_key WHERE id = ? AND user_id = ?", [keyID, userID]))) {
        await sendAPIKeyList(store, io, { userID });
        throw new Error("You do not own this API key.");
    }
}

export const apiKeySocketHandler = (socket: APIKeySocket, store, io) => {
    // Add a new api key
    socket.on("addAPIKey", async (key, callback) => {
        try {
            checkLogin(socket);

            const { userID } = socket;
            let clearKey = "";
            while (clearKey.length < 40) {
                clearKey += crypto.randomUUID().replace(/-/g, "");
            }
            clearKey = clearKey.slice(0, 40);
            let hashedKey = await passwordHash.generate(clearKey);
            checkSameClient(socket, userID);
            key["key"] = hashedKey;
            let model = await APIKey.save(store, key, userID);

            log.debug("apikeys", "Added API Key");

            // Append key ID and prefix to start of key separated by _, used to get
            // correct hash when validating key.
            let formattedKey = "uk" + model.id + "_" + clearKey;
            await sendAPIKeyList(store, io, { userID });
            checkSameClient(socket, userID);

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
                key: formattedKey,
                keyID: model.id,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("getAPIKeyList", async (callback) => {
        try {
            checkLogin(socket);
            await sendAPIKeyList(store, io, socket);
            callback({
                ok: true,
            });
        } catch (e) {
            log.error("apikeys", e);
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("deleteAPIKey", async (keyID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await checkKeyOwner(store, io, keyID, userID);
            log.debug("apikeys", `Deleted API Key: ${keyID} User ID: ${userID}`);

            await store.exec("DELETE FROM api_key WHERE id = ? AND user_id = ? ", [keyID, userID]);

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });

            await sendAPIKeyList(store, io, { userID });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("disableAPIKey", async (keyID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await checkKeyOwner(store, io, keyID, userID);
            log.debug("apikeys", `Disabled Key: ${keyID} User ID: ${userID}`);

            await store.exec("UPDATE api_key SET active = 0 WHERE id = ? AND user_id = ? ", [keyID, userID]);

            callback({
                ok: true,
                msg: "successDisabled",
                msgi18n: true,
            });

            await sendAPIKeyList(store, io, { userID });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("enableAPIKey", async (keyID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await checkKeyOwner(store, io, keyID, userID);
            log.debug("apikeys", `Enabled Key: ${keyID} User ID: ${userID}`);

            await store.exec("UPDATE api_key SET active = 1 WHERE id = ? AND user_id = ? ", [keyID, userID]);

            callback({
                ok: true,
                msg: "successEnabled",
                msgi18n: true,
            });

            await sendAPIKeyList(store, io, { userID });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });
};
