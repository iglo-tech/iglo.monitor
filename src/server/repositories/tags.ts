import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { IdRow, storedTable } from "@/server/repositories/stored-table";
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

export interface TagEntry {
    readonly id: number;
    readonly name: unknown;
    readonly color: unknown;
}

/** The value that a monitor has for a tag. A monitor can have the same tag with several values. */
export interface MonitorTag {
    readonly tagID: number;
    readonly monitorID: number;
    readonly value: unknown;
}

const tags = storedTable("tag", ["name", "color"]);

/** The tags, which all accounts share, and their use by monitors. The caller checks who owns the monitor. */
export class Tags extends Context.Service<
    Tags,
    {
        readonly list: Effect.Effect<ReadonlyArray<TagEntry>, SqliteError>;
        add(input: TagInput): Effect.Effect<TagEntry, SqliteError>;
        change(id: number | undefined, input: TagInput): Effect.Effect<TagEntry, TagNotFound | SqliteError>;
        delete(id: number): Effect.Effect<void, TagNotFound | SqliteError>;
        addToMonitor(tag: MonitorTag): Effect.Effect<void, SqliteError>;
        /** Sets the value of every use of the tag by the monitor. */
        changeOnMonitor(tag: MonitorTag): Effect.Effect<void, MonitorTagNotFound | SqliteError>;
        /** Removes only the uses with this value. */
        deleteFromMonitor(tag: MonitorTag): Effect.Effect<void, MonitorTagNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/Tags") {
    static readonly layer = Layer.effect(
        Tags,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const changeUse = Effect.fnUntraced(function* (sql: string, params: Array<unknown>) {
                const changed = yield* sqlite.getAll(IdRow, sql, params);
                if (changed.length === 0) {
                    return yield* new MonitorTagNotFound({ message: "The monitor does not have this tag." });
                }
            });

            return Tags.of({
                list: tags.find(sqlite),
                add: Effect.fn("Tags.add")(function* ({ name, color }: TagInput) {
                    const [{ id }] = yield* sqlite.getAll(
                        IdRow,
                        "INSERT INTO tag (name, color) VALUES (?, ?) RETURNING id",
                        [name, color]
                    );
                    return { id, name, color };
                }),
                change: Effect.fn("Tags.change")(function* (requested: number | undefined, { name, color }: TagInput) {
                    const [tag] = yield* tags.find(sqlite, "id = ?", [requested]);
                    if (tag === undefined) {
                        return yield* new TagNotFound({ message: "tagNotFound" });
                    }
                    yield* sqlite.exec("UPDATE tag SET name = ?, color = ? WHERE id = ?", [name, color, tag.id]);
                    return { id: tag.id, name, color };
                }),
                delete: Effect.fn("Tags.delete")(function* (id: number) {
                    const deleted = yield* sqlite.getAll(IdRow, "DELETE FROM tag WHERE id = ? RETURNING id", [id]);
                    if (deleted.length === 0) {
                        return yield* new TagNotFound({ message: "tagNotFound" });
                    }
                }),
                addToMonitor: Effect.fn("Tags.addToMonitor")(({ tagID, monitorID, value }: MonitorTag) =>
                    sqlite.exec("INSERT INTO monitor_tag (tag_id, monitor_id, value) VALUES (?, ?, ?)", [
                        tagID,
                        monitorID,
                        value,
                    ])
                ),
                changeOnMonitor: Effect.fn("Tags.changeOnMonitor")(({ tagID, monitorID, value }: MonitorTag) =>
                    changeUse("UPDATE monitor_tag SET value = ? WHERE tag_id = ? AND monitor_id = ? RETURNING id", [
                        value,
                        tagID,
                        monitorID,
                    ])
                ),
                deleteFromMonitor: Effect.fn("Tags.deleteFromMonitor")(({ tagID, monitorID, value }: MonitorTag) =>
                    changeUse(
                        "DELETE FROM monitor_tag WHERE tag_id = ? AND monitor_id = ? AND value IS ? RETURNING id",
                        [tagID, monitorID, value]
                    )
                ),
            });
        })
    );
}
