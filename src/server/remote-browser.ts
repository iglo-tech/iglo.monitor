import { CheckError } from "@/server/connection-error";
import type { SQLiteStoreContract } from "@/server/sqlite-store";

/** What a check reads. It cannot reach `RemoteBrowserRepository` before #113. */
export const RemoteBrowser = {
    async get(store: Pick<SQLiteStoreContract, "getRow">, id: unknown, userID: unknown) {
        const browser = await store.getRow("SELECT id, name, url FROM remote_browser WHERE id = ? AND user_id = ?", [
            id,
            userID,
        ]);
        if (!browser) {
            throw new CheckError("Remote browser not found");
        }
        return browser;
    },
};
