import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { SentID } from "@/server/monitor-id";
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

/** The notifications of each account. */
export class NotificationRepository extends Context.Service<
    NotificationRepository,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<NotificationEntry>, SqliteError>;
        /** With `applyExisting`, all monitors of the account use the notification afterwards. */
        add(
            input: NotificationInput,
            applyExisting: boolean,
            userID: number | null
        ): Effect.Effect<number, NotificationNotFound | SqliteError>;
        change(
            id: typeof SentID.Type,
            input: NotificationInput,
            applyExisting: boolean,
            userID: number | null
        ): Effect.Effect<number, NotificationNotFound | SqliteError>;
        delete(id: typeof SentID.Type, userID: number | null): Effect.Effect<void, NotificationNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/NotificationRepository") {
    static readonly layer = Layer.effect(
        NotificationRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const notFound = new NotificationNotFound({ message: "notification not found" });

            /** Stores the notification with a statement that returns its ID, and its use by the monitors. */
            const save = (sql: string, params: Array<unknown>, applyExisting: boolean, userID: number | null) =>
                sqlite.transaction(
                    Effect.gen(function* () {
                        const [saved] = yield* sqlite.query(IdRow, sql, params);
                        if (saved === undefined) {
                            return yield* notFound;
                        }
                        if (applyExisting) {
                            yield* sqlite.exec(
                                `INSERT INTO monitor_notification (monitor_id, notification_id)
                                 SELECT id, ? FROM monitor WHERE user_id = ? AND NOT EXISTS (
                                     SELECT 1 FROM monitor_notification WHERE monitor_id = monitor.id AND notification_id = ?
                                 ) ORDER BY id`,
                                [saved.id, userID, saved.id]
                            );
                        }
                        return saved.id;
                    })
                );

            return NotificationRepository.of({
                list: Effect.fn("NotificationRepository.list")(function* (userID: number | null) {
                    const rows = yield* notifications.find(sqlite, "user_id = ?", [userID]);
                    return rows.map((row) => ({
                        ...row,
                        active: row.active === 1,
                        isDefault: row.is_default === 1,
                    }));
                }),
                add: Effect.fn("NotificationRepository.add")(
                    (input: NotificationInput, applyExisting: boolean, userID: number | null) =>
                        save(
                            "INSERT INTO notification (name, config, is_default, user_id) VALUES (?, ?, ?, ?) RETURNING id",
                            [input.name, input.config, input.isDefault, userID],
                            applyExisting,
                            userID
                        )
                ),
                change: Effect.fn("NotificationRepository.change")(
                    (id: number, input: NotificationInput, applyExisting: boolean, userID: number | null) =>
                        save(
                            `UPDATE notification SET name = ?, config = ?, is_default = ?
                             WHERE id = ? AND user_id = ? RETURNING id`,
                            [input.name, input.config, input.isDefault, id, userID],
                            applyExisting,
                            userID
                        )
                ),
                delete: Effect.fn("NotificationRepository.delete")(function* (
                    id: typeof SentID.Type,
                    userID: number | null
                ) {
                    const sql = "DELETE FROM notification WHERE id = ? AND user_id = ? RETURNING 1 AS found";
                    if (!(yield* findsRow(sqlite, sql, [id, userID]))) {
                        return yield* notFound;
                    }
                }),
            });
        })
    );
}
