import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { findsRow, IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class TagNotFound extends Schema.TaggedError<TagNotFound>()("TagNotFound", {
    message: Schema.String,
}) {}

export class MonitorTagNotFound extends Schema.TaggedError<MonitorTagNotFound>()("MonitorTagNotFound", {
    message: Schema.String,
}) {}

/** As a client sends it. The database refuses what it cannot store. */
export interface TagInput {
    readonly name?: unknown;
    readonly color?: unknown;
}

/** SQLite compares the ID, so text finds the row as well. */
type ID = number | string | null | undefined;

export interface TagEntry {
    readonly id: number;
    readonly name: unknown;
    readonly color: unknown;
}

/** The value that a monitor has for a tag. A monitor can have the same tag with several values. */
export interface MonitorTag {
    readonly tagID: ID;
    readonly monitorID: ID;
    readonly value: unknown;
}

/** A monitor that has a tag, and its account. */
const TaggedMonitor = Schema.Struct({ monitorID: Schema.Number, userID: Schema.Number });
export type TaggedMonitor = typeof TaggedMonitor.Type;

const tags = storedTable("tag", ["name", "color"]);

/** The tags, which all accounts share, and their use by monitors. The caller checks who owns the monitor. */
export class TagRepository extends Context.Service<
    TagRepository,
    {
        readonly list: Effect.Effect<ReadonlyArray<TagEntry>, SqliteError>;
        add(input: TagInput): Effect.Effect<TagEntry, SqliteError>;
        /** Also returns the monitors that have the tag, of all accounts. */
        change(
            id: ID,
            input: TagInput
        ): Effect.Effect<{ tag: TagEntry; monitors: ReadonlyArray<TaggedMonitor> }, TagNotFound | SqliteError>;
        /** Returns the monitors that had the tag, of all accounts. */
        delete(id: ID): Effect.Effect<ReadonlyArray<TaggedMonitor>, TagNotFound | SqliteError>;
        addToMonitor(tag: MonitorTag): Effect.Effect<void, TagNotFound | SqliteError>;
        /** Sets the value of every use of the tag by the monitor. */
        changeOnMonitor(tag: MonitorTag): Effect.Effect<void, MonitorTagNotFound | SqliteError>;
        /** Removes only the uses with this value. */
        deleteFromMonitor(tag: MonitorTag): Effect.Effect<void, MonitorTagNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/TagRepository") {
    static readonly layer = Layer.effect(
        TagRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const monitorsWith = (id: ID) =>
                sqlite.query(
                    TaggedMonitor,
                    "SELECT DISTINCT m.id AS monitorID, m.user_id AS userID FROM monitor_tag mt " +
                        "JOIN monitor m ON m.id = mt.monitor_id " +
                        "WHERE mt.tag_id = ? AND m.user_id IS NOT NULL ORDER BY m.id",
                    [id]
                );

            const changeUse = Effect.fnUntraced(function* (sql: string, params: Array<unknown>) {
                if (!(yield* findsRow(sqlite, sql, params))) {
                    return yield* new MonitorTagNotFound({ message: "The monitor does not have this tag." });
                }
            });

            return TagRepository.of({
                list: tags.find(sqlite),
                add: Effect.fn("TagRepository.add")(function* ({ name, color }: TagInput) {
                    const [{ id }] = yield* sqlite.query(
                        IdRow,
                        "INSERT INTO tag (name, color) VALUES (?, ?) RETURNING id",
                        [name, color]
                    );
                    return { id, name, color };
                }),
                change: Effect.fn("TagRepository.change")(
                    function* (requested: ID, { name, color }: TagInput) {
                        const [tag] = yield* sqlite.query(
                            IdRow,
                            "UPDATE tag SET name = ?, color = ? WHERE id = ? RETURNING id",
                            [name, color, requested]
                        );
                        if (tag === undefined) {
                            return yield* new TagNotFound({ message: "tagNotFound" });
                        }
                        return { tag: { id: tag.id, name, color }, monitors: yield* monitorsWith(tag.id) };
                    },
                    (changed) => sqlite.transaction(changed)
                ),
                delete: Effect.fn("TagRepository.delete")(
                    function* (id: ID) {
                        // The database deletes the uses together with the tag.
                        const monitors = yield* monitorsWith(id);
                        if (!(yield* findsRow(sqlite, "DELETE FROM tag WHERE id = ? RETURNING 1 AS found", [id]))) {
                            return yield* new TagNotFound({ message: "tagNotFound" });
                        }
                        return monitors;
                    },
                    (deleted) => sqlite.transaction(deleted)
                ),
                addToMonitor: Effect.fn("TagRepository.addToMonitor")(function* ({
                    tagID,
                    monitorID,
                    value,
                }: MonitorTag) {
                    const isAdded = yield* findsRow(
                        sqlite,
                        `INSERT INTO monitor_tag (tag_id, monitor_id, value)
                        SELECT id, ?, ? FROM tag WHERE id = ? RETURNING 1 AS found`,
                        [monitorID, value, tagID]
                    );
                    if (!isAdded) {
                        return yield* new TagNotFound({ message: "tagNotFound" });
                    }
                }),
                changeOnMonitor: Effect.fn("TagRepository.changeOnMonitor")(({ tagID, monitorID, value }: MonitorTag) =>
                    changeUse(
                        "UPDATE monitor_tag SET value = ? WHERE tag_id = ? AND monitor_id = ? RETURNING 1 AS found",
                        [value, tagID, monitorID]
                    )
                ),
                deleteFromMonitor: Effect.fn("TagRepository.deleteFromMonitor")(
                    ({ tagID, monitorID, value }: MonitorTag) =>
                        changeUse(
                            "DELETE FROM monitor_tag WHERE tag_id = ? AND monitor_id = ? AND value IS ? RETURNING 1 AS found",
                            [tagID, monitorID, value]
                        )
                ),
            });
        })
    );
}
