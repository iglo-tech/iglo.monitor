import type { SchemaMigration } from "@/server/db-migrations";

// Uptime Kuma 2.0.x has no `response` column, and 1.23 has none of these. Saving a heartbeat used to add them.
export async function upgrade004HeartbeatColumnsSchema(migration: SchemaMigration) {
    if (!migration.hasTable("heartbeat")) {
        return;
    }

    migration.addColumnIfMissing("heartbeat", "end_time", "DATETIME");
    migration.addColumnIfMissing("heartbeat", "retries", "INTEGER NOT NULL DEFAULT 0");
    migration.addColumnIfMissing("heartbeat", "response", "TEXT");
}
