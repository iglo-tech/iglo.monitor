import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendAPIKeyList } from "@/server/client";
import { log } from "@/server/logger";
import { SentID } from "@/server/monitor-id";
import passwordHash from "@/server/password-hash";
import { ApiKeyRepository } from "@/server/repositories/api-keys";
import type { ApiKeyNotFound } from "@/server/repositories/api-keys";
import { logModule } from "@/server/services/logging";
import type { SqliteError } from "@/server/services/sqlite";
import { checkSameClient, legacyRequest, NoArguments, onRequest } from "@/server/socket-session";

/** The database refuses values that it cannot store. */
const SentKey = Schema.Struct({
    name: Schema.optionalKey(Schema.Unknown),
    active: Schema.optionalKey(Schema.Unknown),
    expires: Schema.optionalKey(Schema.Unknown),
});
const KeyArguments = Schema.Tuple([SentID]);

const newKey = Effect.sync(() => `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "").slice(0, 40));

/** The API keys of an account. */
export function apiKeySocketHandler(
    socket: Parameters<typeof onRequest>[1] & { readonly connected: boolean },
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">
): void {
    const sendKeys = (userID: number) => legacyRequest(() => sendAPIKeyList(runtime, io, { userID }));

    onRequest(
        runtime,
        socket,
        { event: "addAPIKey", args: Schema.Tuple([SentKey]) },
        Effect.fnUntraced(
            function* (userID, [input]) {
                const key = yield* newKey;
                const hash = yield* Effect.promise(() => passwordHash.generate(key));
                yield* checkSameClient(socket, userID);
                const keyID = yield* ApiKeyRepository.use((keys) => keys.add(input, hash, userID));
                yield* Effect.logDebug("Added API Key");
                yield* sendKeys(userID);
                // Only the client that asked may see the key.
                yield* checkSameClient(socket, userID);
                // The ID in the key tells which hash it belongs to.
                return { msg: "successAdded", msgi18n: true, key: `uk${keyID}_${key}`, keyID };
            },
            Effect.annotateLogs(logModule("apikeys"))
        )
    );

    onRequest(runtime, socket, { event: "getAPIKeyList", args: NoArguments }, (userID) =>
        sendKeys(userID).pipe(
            Effect.tapError(({ cause }) => Effect.sync(() => log.error("apikeys", cause))),
            Effect.as({})
        )
    );

    /** Changes a key. If it is missing or of another account, this also corrects the list of the client that asked. */
    const change = (
        done: string,
        msg: string,
        work: (
            keys: ApiKeyRepository["Service"],
            keyID: typeof SentID.Type,
            userID: number
        ) => Effect.Effect<void, ApiKeyNotFound | SqliteError>
    ) =>
        Effect.fnUntraced(
            function* (userID: number, [keyID]: typeof KeyArguments.Type) {
                yield* ApiKeyRepository.use((keys) => work(keys, keyID, userID)).pipe(
                    Effect.tapErrorTag("ApiKeyNotFound", () => sendKeys(userID))
                );
                yield* Effect.logDebug(`${done}: ${keyID} User ID: ${userID}`);
                return { msg, msgi18n: true };
            },
            Effect.annotateLogs(logModule("apikeys"))
        );

    onRequest(
        runtime,
        socket,
        { event: "deleteAPIKey", args: KeyArguments, afterReply: sendKeys },
        change("Deleted API Key", "successDeleted", (keys, keyID, userID) => keys.delete(keyID, userID))
    );

    onRequest(
        runtime,
        socket,
        { event: "disableAPIKey", args: KeyArguments, afterReply: sendKeys },
        change("Disabled Key", "successDisabled", (keys, keyID, userID) => keys.setActive(keyID, false, userID))
    );

    onRequest(
        runtime,
        socket,
        { event: "enableAPIKey", args: KeyArguments, afterReply: sendKeys },
        change("Enabled Key", "successEnabled", (keys, keyID, userID) => keys.setActive(keyID, true, userID))
    );
}
