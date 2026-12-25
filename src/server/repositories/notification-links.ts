import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import { findsRow } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

/** An imported database can hold anything in a field that is `unknown`. */
const LinkedRow = Schema.Struct({
    id: Schema.Int,
    linkID: Schema.Int,
    name: Schema.Unknown,
    config: Schema.Unknown,
    lastAttemptAt: Schema.Unknown,
});

/** A notification that a monitor uses. */
export type LinkedNotification = typeof LinkedRow.Type;

const TimeRow = Schema.Struct({ time: Schema.Unknown });

/** Which notifications a monitor uses, and when each was last tried for it. */
export class NotificationLinkRepository extends Context.Service<
    NotificationLinkRepository,
    {
        /** Each notification once, also if an old database links it twice. */
        list(monitorID: number): Effect.Effect<ReadonlyArray<LinkedNotification>, SqliteError>;
        /** Returns whether the link still exists. Without `deliveredAt`, the time of the last delivery stays. */
        recordAttempt(
            linkID: number,
            attemptedAt: string,
            deliveredAt: string | null
        ): Effect.Effect<boolean, SqliteError>;
        /** When the monitor last went down, not its last failed check. */
        lastDownTime(monitorID: number): Effect.Effect<unknown, SqliteError>;
    }
>()("iglo.monitor/repositories/NotificationLinkRepository") {
    static readonly layer = Layer.effect(
        NotificationLinkRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            return NotificationLinkRepository.of({
                list: Effect.fn("NotificationLinkRepository.list")((monitorID: number) =>
                    sqlite.getAll(
                        LinkedRow,
                        `SELECT notification.id, notification.name, notification.config,
                                monitor_notification.id AS linkID,
                                monitor_notification.last_notification_attempt_at AS lastAttemptAt
                         FROM (
                             SELECT MIN(id) AS id, notification_id
                             FROM monitor_notification
                             WHERE monitor_id = ?
                             GROUP BY notification_id
                         ) AS links
                         JOIN monitor_notification ON monitor_notification.id = links.id
                         JOIN notification ON notification.id = links.notification_id
                         ORDER BY links.id`,
                        [monitorID]
                    )
                ),
                recordAttempt: Effect.fn("NotificationLinkRepository.recordAttempt")(
                    (linkID: number, attemptedAt: string, deliveredAt: string | null) =>
                        findsRow(
                            sqlite,
                            `UPDATE monitor_notification
                             SET last_notification_attempt_at = ?,
                                 last_notification_at = COALESCE(?, last_notification_at)
                             WHERE id = ?
                             RETURNING 1 AS found`,
                            [attemptedAt, deliveredAt, linkID]
                        )
                ),
                lastDownTime: Effect.fn("NotificationLinkRepository.lastDownTime")((monitorID: number) =>
                    Effect.map(
                        sqlite.getAll(
                            TimeRow,
                            "SELECT time FROM heartbeat WHERE monitor_id = ? AND status = ? AND important = 1 ORDER BY time DESC LIMIT 1",
                            [monitorID, DOWN]
                        ),
                        (rows) => rows.at(0)?.time
                    )
                ),
            });
        })
    );
}
