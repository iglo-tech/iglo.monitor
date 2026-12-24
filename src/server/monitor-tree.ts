import type { SQLiteStore, SQLiteTransaction, StoreTransaction } from "@/server/sqlite-store";

/**
 * SQL for the IDs of a monitor and every group above it. A stored loop ends it, because UNION drops repeated rows.
 * @param start SQL for the ID of the monitor. A column of an outer table named `monitor` needs an alias.
 */
export const lineage = (start: string) => `(
    WITH RECURSIVE lineage(id) AS (
        SELECT id FROM monitor WHERE id = ${start}
        UNION
        SELECT monitor.parent FROM monitor JOIN lineage ON monitor.id = lineage.id WHERE monitor.parent IS NOT NULL
    )
    SELECT id FROM lineage
)`;

/**
 * Saves a monitor with the parent that the client sent. The check and the save are one transaction, so that two edits
 * at once cannot complete a loop. `save` must use only the transaction, which holds the write lock.
 */
export async function saveMonitor(
    store: SQLiteStore,
    monitorID: unknown,
    parent: unknown,
    save: (transaction: StoreTransaction) => Promise<void>
) {
    const transaction = await store.begin();
    try {
        await checkParent(transaction, monitorID, parent);
        await save(transaction);
        await transaction.commit();
    } catch (error) {
        await transaction.rollback();
        throw error;
    }
}

/** Refuses a parent that does not exist or that would make the monitor its own ancestor. */
async function checkParent(store: Pick<SQLiteTransaction, "getCell">, monitorID: unknown, parent: unknown) {
    if (parent === null || parent === undefined) {
        return;
    }
    // SQLite compares the ID as it would store it, so a string cannot get past this. A new monitor has no ID yet.
    const allowed = await store.getCell(`SELECT 1 FROM monitor WHERE id = ? AND ? NOT IN ${lineage("?")}`, [
        parent,
        Number(monitorID) || 0,
        parent,
    ]);
    if (!allowed) {
        throw new Error("Invalid Monitor Group");
    }
}

/** Old versions could store a loop of parents. Its monitors count as having no parent. */
export async function getMonitorsInLoop(store: SQLiteStore, monitorIDs: Array<number>) {
    const ids = await store.getCol(
        `SELECT child.id FROM monitor child
         WHERE child.id IN (${monitorIDs.map(() => "?").join(",")}) AND child.id IN ${lineage("child.parent")}`,
        monitorIDs
    );
    return new Set(ids.map(Number));
}
