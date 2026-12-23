import * as Effect from "effect/Effect";
import { addColumnIfMissing, hasTable } from "@/db/schema/migration-helpers";

// Uptime Kuma 2.0.x has no `response` column, and 1.23 has none of these. Saving a heartbeat used to add them.
export const upgrade004HeartbeatColumnsSchema = Effect.gen(function* () {
    if (!(yield* hasTable("heartbeat"))) {
        return;
    }

    yield* addColumnIfMissing("heartbeat", "end_time", "DATETIME");
    yield* addColumnIfMissing("heartbeat", "retries", "INTEGER NOT NULL DEFAULT 0");
    yield* addColumnIfMissing("heartbeat", "response", "TEXT");
});
