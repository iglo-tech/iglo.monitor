import type { SQLiteStore } from "@/server/sqlite-store";

export type OwnedTable = "docker_host" | "monitor" | "notification" | "proxy";

/** Finds a row if the target, the second value, belongs to a different account than the first value. */
export const otherOwnerSql = (table: OwnedTable) =>
    `SELECT 1 AS found FROM "${table}" AS target
     JOIN user AS owner ON owner.id = target.user_id
     JOIN user AS account ON account.id = ?
     WHERE target.id = ? AND owner.id <> account.id`;

/**
 * Whether a row belongs to a different account than the given one. A row or account without an existing
 * owner, as old databases may have, belongs to nobody, so it does not count.
 */
// oxlint-disable-next-line iglo/no-raw-async -- `monitor-check.ts` awaits it until its rewrite (#113).
export async function belongsToOtherAccount(
    store: Pick<SQLiteStore, "getCell">,
    table: OwnedTable,
    id: unknown,
    userID: unknown
): Promise<boolean> {
    return (await store.getCell(otherOwnerSql(table), [userID ?? null, id ?? null])) !== null;
}
