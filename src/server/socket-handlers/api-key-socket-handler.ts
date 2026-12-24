import * as Effect from "effect/Effect";
import passwordHash from "@/server/password-hash";
import { checkLogin, checkSameClient } from "@/server/socket-auth";
import { log } from "@/server/logger";
import { sendAPIKeyList } from "@/server/client";
import { ApiKeyRepository } from "@/server/repositories/api-keys";
import { errorMessage } from "@/server/services/error-message";
import type { ApiKeyInput, ApiKeyNotFound } from "@/server/repositories/api-keys";
import type { SqliteError } from "@/server/services/sqlite";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";

type APIKeySocket = {
    userID: number | null;
    connected: boolean;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

type Ack = (reply: { ok: boolean; msg?: string; msgi18n?: boolean; key?: string; keyID?: number }) => void;

/** Changes a key. If it is missing or of another account, this also corrects the list of the client that asked. */
const changeKey = (
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    userID: number | null,
    change: (keys: ApiKeyRepository["Service"]) => Effect.Effect<void, ApiKeyNotFound | SqliteError>
) =>
    runtime.runPromise(
        ApiKeyRepository.use(change).pipe(
            Effect.tapErrorTag("ApiKeyNotFound", () => Effect.promise(() => sendAPIKeyList(runtime, io, { userID })))
        )
    );

export const apiKeySocketHandler = (
    socket: APIKeySocket,
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">
) => {
    // Add a new api key
    socket.on("addAPIKey", async (key: ApiKeyInput, callback: Ack) => {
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
            const keyID = await runtime.runPromise(ApiKeyRepository.use((keys) => keys.add(key, hashedKey, userID)));

            log.debug("apikeys", "Added API Key");

            // Append key ID and prefix to start of key separated by _, used to get
            // correct hash when validating key.
            let formattedKey = "uk" + keyID + "_" + clearKey;
            await sendAPIKeyList(runtime, io, { userID });
            checkSameClient(socket, userID);

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
                key: formattedKey,
                keyID,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("getAPIKeyList", async (callback: Ack) => {
        try {
            checkLogin(socket);
            await sendAPIKeyList(runtime, io, socket);
            callback({
                ok: true,
            });
        } catch (e) {
            log.error("apikeys", e);
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("deleteAPIKey", async (keyID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await changeKey(runtime, io, userID, (keys) => keys.delete(keyID, userID));
            log.debug("apikeys", `Deleted API Key: ${keyID} User ID: ${userID}`);

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });

            await sendAPIKeyList(runtime, io, { userID });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("disableAPIKey", async (keyID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await changeKey(runtime, io, userID, (keys) => keys.setActive(keyID, false, userID));
            log.debug("apikeys", `Disabled Key: ${keyID} User ID: ${userID}`);

            callback({
                ok: true,
                msg: "successDisabled",
                msgi18n: true,
            });

            await sendAPIKeyList(runtime, io, { userID });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("enableAPIKey", async (keyID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await changeKey(runtime, io, userID, (keys) => keys.setActive(keyID, true, userID));
            log.debug("apikeys", `Enabled Key: ${keyID} User ID: ${userID}`);

            callback({
                ok: true,
                msg: "successEnabled",
                msgi18n: true,
            });

            await sendAPIKeyList(runtime, io, { userID });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });
};
