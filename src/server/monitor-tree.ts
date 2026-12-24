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

/**
 * Refuses to delete a group with its monitors if one of them has an ID that `readMonitorID` refuses. An imported
 * database can hold such an ID, and JavaScript could round it to that of another monitor, so SQLite has to compare it.
 */
export async function checkDescendantIDs(store: Pick<SQLiteStore, "getCell">, groupID: number) {
    const unsafe = await store.getCell(
        `WITH RECURSIVE descendant(id) AS (
            SELECT id FROM monitor WHERE parent = ?
            UNION
            SELECT monitor.id FROM monitor JOIN descendant ON monitor.parent = descendant.id
        )
        SELECT 1 FROM descendant WHERE id NOT BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}`,
        [groupID]
    );
    if (unsafe) {
        throw new Error(
            `A monitor in this group has an ID outside 1 to ${Number.MAX_SAFE_INTEGER} and cannot be deleted.`
        );
    }
}

/** Whether every group above a monitor is active. */
export async function areGroupsActive(store: Pick<SQLiteStore, "getAll">, monitorID: number) {
    const rows = await store.getAll(`SELECT id, parent, active FROM monitor WHERE id IN ${lineage("?")}`, [monitorID]);
    return new MonitorTree(rows).isRunnable(monitorID);
}

/** What a `MonitorTree` needs to know about every monitor. */
export const MONITOR_TREE_SQL = "SELECT id, name, parent, active FROM monitor ORDER BY id";

/** Reads the groups and children of all monitors with one query. */
export async function readMonitorTree(store: Pick<SQLiteStore, "getAll">) {
    return new MonitorTree(await store.getAll(MONITOR_TREE_SQL));
}

type Row = Awaited<ReturnType<SQLiteStore["getAll"]>>[number];

/** Old versions could store a loop of parents. Its monitors count as having no parent. */
export class MonitorTree {
    readonly #monitors: Map<number, Row>;
    readonly #children = new Map<number, Array<Row>>();

    constructor(rows: ReadonlyArray<Row>) {
        this.#monitors = new Map(rows.map((row) => [Number(row.id), row]));
        for (const row of rows) {
            const parent = Number(row.parent);
            this.#children.set(parent, [...(this.#children.get(parent) ?? []), row]);
        }
    }

    /** The monitor and what its parents lead to, and the monitor at which a loop begins. */
    #line(monitorID: number) {
        const line = new Set<Row>();
        let next = this.#monitors.get(Number(monitorID));
        while (next && !line.has(next)) {
            line.add(next);
            next = this.#monitors.get(Number(next.parent));
        }
        return { line: [...line], loop: next };
    }

    /** The groups above a monitor, the nearest first. */
    #groups(monitorID: number) {
        const { line, loop } = this.#line(monitorID);
        return line.slice(1, loop ? line.indexOf(loop) + 1 : line.length);
    }

    isInLoop(monitorID: number) {
        const { line, loop } = this.#line(monitorID);
        return loop !== undefined && loop === line[0];
    }

    /** Whether every group above the monitor is active. */
    isRunnable(monitorID: number) {
        return this.#groups(monitorID).every(({ active }) => active === 1);
    }

    groupIDs(monitorID: number) {
        return this.#groups(monitorID).map(({ id }) => Number(id));
    }

    /** The names of the groups above the monitor, from the top. */
    groupNames(monitorID: number) {
        return this.#groups(monitorID)
            .map(({ name }) => name)
            .reverse();
    }

    /** Everything below a monitor. Each child is followed by what is below it. */
    descendantIDs(monitorID: number): Array<number> {
        const { line } = this.#line(monitorID);
        return (this.#children.get(Number(monitorID)) ?? [])
            .filter((child) => !line.includes(child))
            .flatMap(({ id }) => [Number(id), ...this.descendantIDs(Number(id))]);
    }
}
