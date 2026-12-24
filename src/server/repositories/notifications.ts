import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { findsRow, IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class NotificationNotFound extends Schema.TaggedError<NotificationNotFound>()("NotificationNotFound", {
    message: Schema.String,
}) {}

/** The database refuses what it cannot store. */
export interface NotificationInput {
    readonly name: unknown;
    readonly isDefault: unknown;
    /** All fields of the form as JSON. */
    readonly config: string;
}

export interface NotificationEntry {
    readonly id: number;
    readonly name: unknown;
    readonly user_id: unknown;
    readonly config: unknown;
    readonly active: boolean;
    readonly is_default: unknown;
    readonly isDefault: boolean;
}

const notifications = storedTable("notification", ["name", "active", "user_id", "is_default", "config"]);
const monitors = storedTable("monitor", []);
const links = storedTable("monitor_notification", []);

/** The notifications of each account. */
export class Notifications extends Context.Service<
    Notifications,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<NotificationEntry>, SqliteError>;
        /** With `applyExisting`, all monitors of the account use the notification afterwards. */
        add(
            input: NotificationInput,
            applyExisting: boolean,
            userID: number | null
        ): Effect.Effect<number, SqliteError>;
        change(
            id: number,
            input: NotificationInput,
            applyExisting: boolean,
            userID: number | null
        ): Effect.Effect<number, NotificationNotFound | SqliteError>;
        delete(id: number, userID: number | null): Effect.Effect<void, NotificationNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/Notifications") {
    static readonly layer = Layer.effect(
        Notifications,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const notFound = new NotificationNotFound({ message: "notification not found" });

            const applyToMonitors = Effect.fnUntraced(function* (id: number, userID: number | null) {
                for (const monitor of yield* monitors.find(sqlite, "user_id = ?", [userID])) {
                    const pair = [monitor.id, id];
                    const [link] = yield* links.find(sqlite, "monitor_id = ? AND notification_id = ?", pair);
                    if (link === undefined) {
                        yield* sqlite.exec(
                            "INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, ?)",
                            pair
                        );
                    }
                }
            });

            return Notifications.of({
                list: Effect.fn("Notifications.list")(function* (userID: number | null) {
                    const rows = yield* notifications.find(sqlite, "user_id = ?", [userID]);
                    return rows.map((row) => ({
                        ...row,
                        active: row.active === 1,
                        isDefault: row.is_default === 1,
                    }));
                }),
                add: Effect.fn("Notifications.add")(function* (
                    input: NotificationInput,
                    applyExisting: boolean,
                    userID: number | null
                ) {
                    const [{ id }] = yield* sqlite.query(
                        IdRow,
                        "INSERT INTO notification (name, config, is_default, user_id) VALUES (?, ?, ?, ?) RETURNING id",
                        [input.name, input.config, input.isDefault, userID]
                    );
                    if (applyExisting) {
                        yield* applyToMonitors(id, userID);
                    }
                    return id;
                }),
                change: Effect.fn("Notifications.change")(function* (
                    requested: number,
                    input: NotificationInput,
                    applyExisting: boolean,
                    userID: number | null
                ) {
                    const [notification] = yield* sqlite.query(
                        IdRow,
                        `UPDATE notification SET name = ?, config = ?, is_default = ?
                         WHERE id = ? AND user_id = ? RETURNING id`,
                        [input.name, input.config, input.isDefault, requested, userID]
                    );
                    if (notification === undefined) {
                        return yield* notFound;
                    }
                    if (applyExisting) {
                        yield* applyToMonitors(notification.id, userID);
                    }
                    return notification.id;
                }),
                delete: Effect.fn("Notifications.delete")(function* (id: number, userID: number | null) {
                    const sql = "DELETE FROM notification WHERE id = ? AND user_id = ? RETURNING 1 AS found";
                    if (!(yield* findsRow(sqlite, sql, [id, userID]))) {
                        return yield* notFound;
                    }
                }),
            });
        })
    );
}
