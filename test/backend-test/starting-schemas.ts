import fs from "node:fs";
import path from "node:path";
import * as Effect from "effect/Effect";
import type { Database as BunDatabase } from "bun:sqlite";
import { applySqlFile } from "@/db/schema/sql-utils";
import { SCHEMA_VERSION_KEY, getSchemaVersion, runPendingUpgrades } from "@/server/db-migrations";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

const projectRoot = path.join(import.meta.dirname, "../..");
const upstreamSchemas = path.join(import.meta.dirname, "fixtures/upstream-kuma-schemas");

function readSchema(file: string) {
    return fs.readFileSync(file, "utf8");
}

export const hasTable = (db: BunDatabase, table: string) =>
    db.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !== null;

export const hasColumn = (db: BunDatabase, table: string, column: string) =>
    db.query("SELECT name FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== null;

export const storedVersion = (store: SQLiteStore) =>
    Effect.runPromise(Effect.provide(getSchemaVersion, Sqlite.layerFromStore(store)));

/** Opens the database as a start of the server does. After a failed upgrade the store stays open for the test. */
export async function connectAndUpgrade(store: SQLiteStore, file: string) {
    await store.connect({ sqlitePath: file, templatePath: null, testMode: true });
    await Effect.runPromise(Effect.provide(runPendingUpgrades, Sqlite.layerFromStore(store)));
}

export function setSchemaVersion(db: BunDatabase, version: number) {
    db.run(
        `INSERT INTO setting ("key", value) VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET value = excluded.value`,
        [SCHEMA_VERSION_KEY, String(version)]
    );
}

function applyCurrentSchema(db: BunDatabase) {
    applySqlFile(db, readSchema(path.join(projectRoot, "src/db/schema/current.sql")));
}

// Versions 1 and 2 kept the resend state on the monitor.
function applySchemaBeforeResendMigration(db: BunDatabase) {
    applyCurrentSchema(db);
    db.run("ALTER TABLE monitor_notification DROP COLUMN last_notification_at");
    db.run("ALTER TABLE monitor_notification DROP COLUMN last_notification_attempt_at");
    db.run("ALTER TABLE monitor ADD COLUMN resend_interval INTEGER NOT NULL DEFAULT 0");
}

export const startingSchemas = {
    "Uptime Kuma 2.0.0-2.0.2": {
        version: null,
        create: (db) => applySqlFile(db, readSchema(path.join(upstreamSchemas, "2.0.sql"))),
    },
    "Uptime Kuma 2.1.1-2.3.2": {
        version: null,
        create: (db) => applySqlFile(db, readSchema(path.join(upstreamSchemas, "2.1.sql"))),
    },
    "Uptime Kuma 2.4.0": {
        version: null,
        create: (db) => applySqlFile(db, readSchema(path.join(upstreamSchemas, "2.4.sql"))),
    },
    "iglo.monitor schema version 1": { version: 1, create: applySchemaBeforeResendMigration },
    "iglo.monitor schema version 2": { version: 2, create: applySchemaBeforeResendMigration },
    "iglo.monitor schema version 3": { version: 3, create: applyCurrentSchema },
    "iglo.monitor schema version 3 without heartbeat.response": {
        version: 3,
        create(db) {
            applyCurrentSchema(db);
            db.run("ALTER TABLE heartbeat DROP COLUMN response");
        },
    },
    "iglo.monitor schema version 3 without any heartbeat column added since Uptime Kuma 1.23": {
        version: 3,
        create(db) {
            applyCurrentSchema(db);
            for (const column of ["end_time", "retries", "response"]) {
                db.run(`ALTER TABLE heartbeat DROP COLUMN ${column}`);
            }
        },
    },
} satisfies Record<string, { version: number | null; create: (db: BunDatabase) => void }>;
