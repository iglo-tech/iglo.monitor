import type { SQLiteStore } from "@/server/sqlite-store";

export type OwnedTable = "docker_host" | "monitor" | "notification" | "proxy";

/**
 * Whether a row belongs to a different account than the given one. A row or account without an existing
 * owner, as old databases may have, belongs to nobody, so it does not count.
 */
export async function belongsToOtherAccount(
    store: Pick<SQLiteStore, "getCell">,
    table: OwnedTable,
    id: unknown,
    userID: unknown
): Promise<boolean> {
    const other = await store.getCell(
        `SELECT 1 FROM "${table}" AS target
         JOIN user AS owner ON owner.id = target.user_id
         JOIN user AS account ON account.id = ?
         WHERE target.id = ? AND owner.id <> account.id`,
        [userID ?? null, id ?? null]
    );
    return other !== null;
}
