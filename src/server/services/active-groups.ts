import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { lineage, MonitorTree } from "@/server/monitor-tree";
import type { Sqlite } from "@/server/services/sqlite";

const AnyRow = Schema.Record(Schema.String, Schema.Unknown);

/** A monitor and the groups above it. */
export const lineageOf = (sqlite: Sqlite["Service"], monitorID: number) =>
    Effect.map(
        sqlite.getAll(AnyRow, `SELECT id, parent, active FROM monitor WHERE id IN ${lineage("?")}`, [monitorID]),
        (rows) => new MonitorTree(rows)
    );

/** Whether every group above a monitor is active. Below a paused one a monitor stays silent. */
export const areGroupsActive = (sqlite: Sqlite["Service"], monitorID: number) =>
    Effect.map(lineageOf(sqlite, monitorID), (tree) => tree.isRunnable(monitorID));
