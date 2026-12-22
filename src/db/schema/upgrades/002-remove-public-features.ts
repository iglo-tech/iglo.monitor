import type { SQLiteTransaction } from "@/server/db-migrations";

export async function upgrade002RemovePublicFeatures(store: SQLiteTransaction) {
    await store.exec('DROP TABLE IF EXISTS "maintenance_status_page"');
    await store.exec('DROP TABLE IF EXISTS "monitor_group"');
    await store.exec('DROP TABLE IF EXISTS "status_page_cname"');
    await store.exec('DROP TABLE IF EXISTS "incident"');
    await store.exec('DROP TABLE IF EXISTS "group"');
    await store.exec('DROP TABLE IF EXISTS "status_page"');
    await store.exec(
        `UPDATE setting SET value = ?
         WHERE "key" = 'entryPage'
           AND (substr(value, 1, 12) = '"statusPage-' OR substr(value, 1, 11) = 'statusPage-')`,
        [JSON.stringify("dashboard")]
    );
}
