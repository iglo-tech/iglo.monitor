import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { parseJsonSetting } from "@/server/json-setting";
import { lineage, MonitorTree } from "@/server/monitor-tree";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class AlertNotPrepared extends Schema.TaggedError<AlertNotPrepared>()("AlertNotPrepared", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

class DeliveryFailed extends Schema.TaggedError<DeliveryFailed>()("DeliveryFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** The parts of an alert that code which is not rewritten yet provides. */
interface LegacyAlerts {
    /** Fails if the service refuses the message or the settings cannot be used. */
    readonly deliver: (
        settings: unknown,
        text: string,
        monitor: MonitorDetails,
        heartbeat: HeartbeatDetails
    ) => Promise<void>;
}

export interface StatusAlert {
    readonly monitorID: number;
    readonly monitorName: string;
    readonly status: number;
    readonly message: string | undefined;
    /** When the check ran, as it is stored. */
    readonly time: string;
    /** The first result of a monitor only alerts if it is down. */
    readonly isFirst: boolean;
    /** What `due` has returned, for an alert that repeats an earlier one. */
    readonly repeat?: ReadonlyArray<LinkedNotification>;
    /** Read only if somebody gets the alert. */
    readonly details: () => Promise<{ monitor: () => MonitorDetails; heartbeat: HeartbeatDetails }>;
}

const AnyRow = Schema.Record(Schema.String, Schema.Unknown);

const Config = Schema.fromJsonString(
    Schema.Struct({ resendInterval: Schema.optional(Schema.Unknown), resend_interval: Schema.optional(Schema.Unknown) })
);

/** `YYYY-MM-DD HH:mm:ss.SSS` in UTC, as the database stores a time. */
const storedTime = (time: DateTime.Utc) => DateTime.formatIso(time).slice(0, -1).replace("T", " ");

/** The milliseconds of a stored time, which is in UTC also without saying so. */
const parseTime = (stored: unknown) => {
    const text = String(stored);
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(" ", "T")}Z`);
};

const isDue = ({ config, lastAttemptAt }: LinkedNotification, now: number, tolerance: number) =>
    Effect.match(Schema.decodeUnknownEffect(Config)(config), {
        // Settings that cannot be read ask for no repeats.
        onFailure: () => false,
        onSuccess: ({ resendInterval, resend_interval: oldName }) => {
            const minutes = Number(resendInterval ?? oldName);
            if (!Number.isSafeInteger(minutes) || minutes <= 0) {
                return false;
            }
            const passed = lastAttemptAt ? now - parseTime(lastAttemptAt) : Number.NaN;
            return !Number.isFinite(passed) || passed < 0 || passed + tolerance >= minutes * 60_000;
        },
    });

/** Returns when the service took the message, or null after a failure. */
const deliverWith = (
    deliver: LegacyAlerts["deliver"],
    { name, config }: LinkedNotification,
    text: string,
    monitor: () => MonitorDetails,
    details: HeartbeatDetails
) =>
    Effect.tryPromise({
        try: async () => deliver(parseJsonSetting(String(config)), text, monitor(), details),
        catch: (cause) => new DeliveryFailed({ message: errorMessage(cause), cause }),
    }).pipe(
        Effect.andThen(Effect.map(DateTime.now, storedTime)),
        Effect.catchTag("DeliveryFailed", ({ cause }) =>
            Effect.logError(`Cannot send notification to ${String(name)}`).pipe(
                Effect.andThen(Effect.logError(cause)),
                Effect.as<string | null>(null)
            )
        )
    );

/** Tells the owner of a monitor about its status, through the notifications that the monitor uses. */
export class MonitorAlerts extends Context.Service<
    MonitorAlerts,
    {
        /**
         * The notifications that repeat their alert while a monitor stays down, and whose interval has passed since the
         * last attempt. A check may run a little early, by `tolerance` milliseconds.
         */
        due(
            monitorID: number,
            time: string,
            tolerance: number
        ): Effect.Effect<ReadonlyArray<LinkedNotification>, SqliteError>;
        /** A notification that fails is logged and does not stop the others. */
        send(alert: StatusAlert): Effect.Effect<void, AlertNotPrepared | SqliteError>;
    }
>()("iglo.monitor/services/MonitorAlerts") {
    static readonly layerFromLegacy = ({ deliver }: LegacyAlerts) =>
        Layer.effect(
            MonitorAlerts,
            Effect.gen(function* () {
                const sqlite = yield* Sqlite;
                const links = yield* NotificationLinkRepository;

                const areGroupsActive = (monitorID: number) =>
                    Effect.map(
                        sqlite.getAll(AnyRow, `SELECT id, parent, active FROM monitor WHERE id IN ${lineage("?")}`, [
                            monitorID,
                        ]),
                        (rows) => new MonitorTree(rows).isRunnable(monitorID)
                    );

                /** Returns whether the attempt is stored. */
                const record = ({ linkID }: LinkedNotification, attemptedAt: string, deliveredAt: string | null) =>
                    links.recordAttempt(linkID, attemptedAt, deliveredAt).pipe(
                        Effect.catchTag("SqliteError", (error) =>
                            Effect.gen(function* () {
                                yield* Effect.logError(`Cannot persist notification timing for relation ${linkID}`);
                                yield* Effect.logError(error.cause);
                                return false;
                            })
                        )
                    );

                const lastDownTime = ({ monitorID, monitorName }: StatusAlert) =>
                    links
                        .lastDownTime(monitorID)
                        .pipe(
                            Effect.catchTag("SqliteError", (error) =>
                                Effect.logDebug(`[${monitorName}] Could not calculate downtime: ${error.message}`)
                            )
                        );

                const sendAll = Effect.fnUntraced(function* (
                    alert: StatusAlert,
                    notifications: ReadonlyArray<LinkedNotification>
                ) {
                    const { monitor, heartbeat } = yield* Effect.tryPromise({
                        try: alert.details,
                        catch: (cause) => new AlertNotPrepared({ message: errorMessage(cause), cause }),
                    });
                    const downTime = alert.status === UP ? yield* lastDownTime(alert) : undefined;
                    // Some services refuse a message without a text.
                    const details = {
                        ...heartbeat,
                        msg: heartbeat.msg || "N/A",
                        // An imported database can hold any value as the time.
                        lastDownTime: typeof downTime === "string" ? downTime : undefined,
                    };
                    const status = alert.status === UP ? "✅ Up" : "🔴 Down";
                    const text = `[${alert.monitorName}] [${status}] ${alert.message}`;
                    const isRepeat = alert.repeat !== undefined;

                    for (const notification of notifications) {
                        // Stored before a repeat is sent, so that a database that cannot be written does not repeat it
                        // with every check.
                        if (isRepeat && !(yield* record(notification, alert.time, null))) {
                            continue;
                        }
                        const deliveredAt = yield* deliverWith(deliver, notification, text, monitor, details);
                        if (!isRepeat || deliveredAt !== null) {
                            yield* record(notification, alert.time, deliveredAt);
                        }
                    }
                });

                return MonitorAlerts.of({
                    due: Effect.fn("MonitorAlerts.due")(function* (monitorID: number, time: string, tolerance: number) {
                        const now = parseTime(time);
                        return yield* Effect.filter(yield* links.list(monitorID), (link) =>
                            isDue(link, now, tolerance)
                        );
                    }),
                    send: Effect.fn("MonitorAlerts.send")(
                        function* (alert: StatusAlert) {
                            if (
                                !(yield* areGroupsActive(alert.monitorID)) ||
                                (alert.isFirst && alert.status !== DOWN)
                            ) {
                                return;
                            }
                            const notifications = alert.repeat ?? (yield* links.list(alert.monitorID));
                            if (notifications.length > 0) {
                                yield* sendAll(alert, notifications);
                            }
                        },
                        Effect.annotateLogs(logModule("monitor"))
                    ),
                });
            })
        );
}
