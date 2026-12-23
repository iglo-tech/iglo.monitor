import {
    upgrade001UpstreamBaselineData,
    upgrade001UpstreamBaselineSchema,
} from "@/db/schema/upgrades/001-upstream-baseline.js";
import { upgrade002RemovePublicFeatures } from "@/db/schema/upgrades/002-remove-public-features";
import {
    upgrade003NotificationResendIntervalData,
    upgrade003NotificationResendIntervalSchema,
} from "@/db/schema/upgrades/003-notification-resend-interval";
import { upgrade004HeartbeatColumnsSchema } from "@/db/schema/upgrades/004-heartbeat-columns";
import { log } from "@/server/logger";

// Persisted by the first rewrite migration series. Keep the value for existing databases.
export const SCHEMA_VERSION_KEY = "buna_schema_version";
export const LATEST_SCHEMA_VERSION = 4;

export interface SQLiteTransaction {
    exec(sql: string, params?: unknown[]): Promise<unknown>;
    getAll(sql: string, params?: unknown[]): Promise<unknown[]>;
    getRow(sql: string, params?: unknown[]): Promise<unknown>;
    getCell(sql: string, params?: unknown[]): Promise<unknown>;
    hasTable(table: string): Promise<boolean>;
    commit(): Promise<void>;
    rollback(): Promise<void>;
}

/** The statements of `SQLiteStoreContract.transact`. They run at once, on the connection that holds the transaction. */
export interface SynchronousTransaction {
    exec(sql: string, params?: unknown[]): void;
    getAll(sql: string, params?: unknown[]): unknown[];
    /** Runs the body in a savepoint, so that its writes can be undone without ending the transaction. */
    nested<Result>(body: TransactionBody<Result>): Result;
}

/** Writes stay only when `commit` is true. */
export type TransactionBody<Result> = (transaction: SynchronousTransaction) => { commit: boolean; result: Result };

export interface SQLiteStoreContract {
    exec(sql: string, params?: unknown[]): Promise<unknown>;
    getAll(sql: string, params?: unknown[]): Promise<unknown[]>;
    getRow(sql: string, params?: unknown[]): Promise<unknown>;
    getCell(sql: string, params?: unknown[]): Promise<unknown>;
    find(table: string, condition?: string, params?: unknown[]): Promise<unknown[]>;
    findOne(table: string, condition?: string, params?: unknown[]): Promise<unknown>;
    hasTable(table: string): Promise<boolean>;
    begin(): Promise<SQLiteTransaction>;
    transact<Result>(body: TransactionBody<Result>, signal?: AbortSignal): Promise<Result>;
    connect(options: { sqlitePath: string; templatePath: string; testMode?: boolean }): Promise<void>;
    close(): Promise<void>;
    isOpen(): boolean;
}

/**
 * Upgrade recovery notes:
 * - SQLite DDL in runData participates in the upgrade transaction.
 * - The separate schema phase runs outside the transaction and may persist if the data phase fails.
 * - DML (GameDig rewrites, LINE Notify deletes, etc.) rolls back with the data transaction.
 * - SCHEMA_VERSION_KEY is only bumped after the data phase succeeds.
 * - On failure: restart to retry; schema steps are idempotent, data migrations re-run.
 * - For severely broken DBs: restore from backup or replace with a fresh out/kuma.db.
 */

interface SchemaUpgrade {
    version: number;
    name: string;
    runSchema?: (migration: SchemaMigration) => Promise<void>;
    runData?: (store: SQLiteTransaction) => Promise<void>;
}

export interface SchemaMigration {
    exec(sql: string, params?: unknown[]): unknown;
    hasTable(table: string): boolean;
    hasColumn(table: string, column: string): boolean;
    addColumnIfMissing(table: string, column: string, type: string): boolean;
    createIndexIfMissing(sql: string, indexName: string): boolean;
}

const upgrades: SchemaUpgrade[] = [
    {
        version: 1,
        name: "001-upstream-baseline",
        runSchema: upgrade001UpstreamBaselineSchema,
        runData: upgrade001UpstreamBaselineData,
    },
    {
        version: 2,
        name: "002-remove-public-features",
        runData: upgrade002RemovePublicFeatures,
    },
    {
        version: 3,
        name: "003-notification-resend-interval",
        runSchema: upgrade003NotificationResendIntervalSchema,
        runData: upgrade003NotificationResendIntervalData,
    },
    {
        version: 4,
        name: "004-heartbeat-columns",
        runSchema: upgrade004HeartbeatColumnsSchema,
    },
];

export async function getSchemaVersion(store: Pick<SQLiteStoreContract, "hasTable" | "getCell">) {
    if (!(await store.hasTable("setting"))) {
        return null;
    }

    const value = await store.getCell('SELECT value FROM setting WHERE "key" = ?', [SCHEMA_VERSION_KEY]);
    if (value === null || value === undefined || value === "") {
        return null;
    }

    const parsed = Number.parseInt(String(value), 10);
    return Number.isFinite(parsed) ? parsed : null;
}

export async function setSchemaVersion(store: Pick<SQLiteTransaction, "getRow" | "exec">, version: number) {
    const existing = await store.getRow('SELECT id FROM setting WHERE "key" = ?', [SCHEMA_VERSION_KEY]);
    if (existing) {
        await store.exec('UPDATE setting SET value = ? WHERE "key" = ?', [String(version), SCHEMA_VERSION_KEY]);
        return;
    }

    await store.exec('INSERT INTO setting ("key", value) VALUES (?, ?)', [SCHEMA_VERSION_KEY, String(version)]);
}

export async function resolveCurrentSchemaVersion(store: Pick<SQLiteStoreContract, "hasTable" | "getCell">) {
    const explicitVersion = await getSchemaVersion(store);
    if (explicitVersion !== null) {
        return explicitVersion;
    }

    log.info("db", `No ${SCHEMA_VERSION_KEY} found; treating database as upstream Uptime Kuma 2.x baseline`);
    return 0;
}

export async function runPendingUpgrades(
    store: Pick<SQLiteStoreContract, "hasTable" | "getCell" | "begin">,
    migration: SchemaMigration
) {
    let currentVersion = await resolveCurrentSchemaVersion(store);

    for (const upgrade of upgrades) {
        if (currentVersion >= upgrade.version) {
            continue;
        }

        log.info("db", `Running schema upgrade ${upgrade.name} (v${upgrade.version})`);

        if (upgrade.runSchema) {
            log.debug("db", `Applying schema phase for ${upgrade.name} (outside the upgrade transaction)`);
            await upgrade.runSchema(migration);
        }

        const transaction = await store.begin();
        try {
            if (upgrade.runData) {
                await upgrade.runData(transaction);
            }
            await setSchemaVersion(transaction, upgrade.version);
            await transaction.commit();
            currentVersion = upgrade.version;
            log.info("db", `Schema upgrade ${upgrade.name} completed`);
        } catch (error) {
            await transaction.rollback();
            log.error(
                "db",
                `Schema upgrade ${upgrade.name} data phase failed; transaction rolled back (separate schema phase may persist)`
            );
            throw error;
        }
    }
}
