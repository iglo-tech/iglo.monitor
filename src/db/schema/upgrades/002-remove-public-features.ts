import * as Effect from "effect/Effect";
import { Sqlite } from "@/server/services/sqlite";

export const upgrade002RemovePublicFeatures = Effect.gen(function* () {
    const sqlite = yield* Sqlite;
    yield* sqlite.exec('DROP TABLE IF EXISTS "maintenance_status_page"');
    yield* sqlite.exec('DROP TABLE IF EXISTS "monitor_group"');
    yield* sqlite.exec('DROP TABLE IF EXISTS "status_page_cname"');
    yield* sqlite.exec('DROP TABLE IF EXISTS "incident"');
    yield* sqlite.exec('DROP TABLE IF EXISTS "group"');
    yield* sqlite.exec('DROP TABLE IF EXISTS "status_page"');
    yield* sqlite.exec(
        `UPDATE setting SET value = ?
         WHERE "key" = 'entryPage'
           AND (substr(value, 1, 12) = '"statusPage-' OR substr(value, 1, 11) = 'statusPage-')`,
        [JSON.stringify("dashboard")]
    );
});
