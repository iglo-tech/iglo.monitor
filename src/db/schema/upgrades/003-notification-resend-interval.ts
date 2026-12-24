import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { addColumnIfMissing, hasColumn, hasTable } from "@/db/schema/migration-helpers";
import { Sqlite } from "@/server/services/sqlite";

const DEFAULT_LEGACY_INTERVAL_SECONDS = 60;

function legacyInterval(value: unknown) {
    const interval = Number(value);
    return Number.isSafeInteger(interval) && interval >= 0 ? interval : 0;
}

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

// The columns of an imported database can hold anything, and one bad row must not stop the upgrade.
const Relation = Schema.Struct({
    notification_id: Schema.Unknown,
    interval: Schema.Unknown,
    resend_interval: Schema.Unknown,
});
const NotificationRow = Schema.Struct({ id: Schema.Unknown, config: Schema.Unknown });
const HeartbeatRow = Schema.Struct({ monitor_id: Schema.Unknown, last_notification_at: Schema.Unknown });

function legacyResendIntervalMinutes(resendInterval: unknown, monitorInterval: unknown) {
    const legacyChecks = legacyInterval(resendInterval);
    if (legacyChecks === 0) {
        return 0;
    }

    const intervalSeconds = Number(monitorInterval);
    const effectiveIntervalSeconds =
        Number.isFinite(intervalSeconds) && intervalSeconds > 0 ? intervalSeconds : DEFAULT_LEGACY_INTERVAL_SECONDS;
    const convertedMinutes = Math.ceil((legacyChecks * effectiveIntervalSeconds) / 60);
    return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, convertedMinutes));
}

export const upgrade003NotificationResendIntervalSchema = Effect.gen(function* () {
    if (!(yield* hasTable("monitor_notification"))) {
        return;
    }

    yield* addColumnIfMissing("monitor_notification", "last_notification_at", "DATETIME");
    yield* addColumnIfMissing("monitor_notification", "last_notification_attempt_at", "DATETIME");
});

const migrateNotificationResendIntervals = Effect.gen(function* () {
    if (
        !(yield* hasTable("monitor")) ||
        !(yield* hasTable("monitor_notification")) ||
        !(yield* hasTable("notification")) ||
        !(yield* hasColumn("monitor", "resend_interval"))
    ) {
        return;
    }

    const sqlite = yield* Sqlite;
    const relations = yield* sqlite.getAll(
        Relation,
        `SELECT monitor_notification.notification_id, monitor.interval, monitor.resend_interval
         FROM monitor_notification
         JOIN monitor ON monitor.id = monitor_notification.monitor_id`
    );

    // The longest interval of the linked monitors counts, unless one of them had repeats turned off.
    const intervals = new Map<unknown, number>();
    for (const relation of relations) {
        const interval = legacyResendIntervalMinutes(relation.resend_interval, relation.interval);
        const known = intervals.get(relation.notification_id);
        intervals.set(
            relation.notification_id,
            interval === 0 || known === 0 ? 0 : Math.max(interval, known ?? interval)
        );
    }

    const notifications = yield* sqlite.getAll(NotificationRow, "SELECT id, config FROM notification");
    for (const notification of notifications) {
        const resendInterval = intervals.get(notification.id) ?? 0;
        if (resendInterval === 0) {
            continue;
        }

        const config: unknown = yield* Effect.orElseSucceed(decodeJson(notification.config), () => null);
        if (!Predicate.isObject(config) || "resendInterval" in config || "resend_interval" in config) {
            continue;
        }

        yield* sqlite.exec("UPDATE notification SET config = ? WHERE id = ?", [
            JSON.stringify({ ...config, resendInterval }),
            notification.id,
        ]);
    }
});

const migrateNotificationResendState = Effect.gen(function* () {
    if (!(yield* hasTable("heartbeat")) || !(yield* hasTable("monitor_notification"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    const heartbeats = yield* sqlite.getAll(
        HeartbeatRow,
        `SELECT monitor_id, MAX(time) AS last_notification_at
         FROM heartbeat
         WHERE (important = 1 AND status IN (0, 1))
            OR (status = 0 AND down_count = 0)
         GROUP BY monitor_id`
    );

    for (const { monitor_id: monitorID, last_notification_at: time } of heartbeats) {
        if (!time) {
            continue;
        }

        yield* sqlite.exec(
            `UPDATE monitor_notification
             SET last_notification_at = COALESCE(last_notification_at, ?),
                 last_notification_attempt_at = COALESCE(last_notification_attempt_at, ?)
             WHERE monitor_id = ?`,
            [time, time, monitorID]
        );
    }
});

const removeLegacyMonitorResendState = Effect.gen(function* () {
    if (!(yield* hasTable("monitor"))) {
        return;
    }

    const sqlite = yield* Sqlite;
    for (const column of ["resend_interval", "last_notification_at", "last_notification_attempt_at"]) {
        if (yield* hasColumn("monitor", column)) {
            yield* sqlite.exec(`ALTER TABLE "monitor" DROP COLUMN "${column}"`);
        }
    }
});

export const upgrade003NotificationResendIntervalData = Effect.gen(function* () {
    yield* migrateNotificationResendIntervals;
    yield* migrateNotificationResendState;
    yield* removeLegacyMonitorResendState;
});
