import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { SentID } from "@/server/monitor-id";
import { IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class RemoteBrowserNotFound extends Schema.TaggedError<RemoteBrowserNotFound>()("RemoteBrowserNotFound", {
    message: Schema.String,
}) {}

export class RemoteBrowserInUse extends Schema.TaggedError<RemoteBrowserInUse>()("RemoteBrowserInUse", {
    message: Schema.String,
}) {}

/** As a client sends it. The database refuses what it cannot store. */
export interface RemoteBrowserInput {
    readonly name?: unknown;
    readonly url?: unknown;
}

export interface RemoteBrowserEntry {
    readonly id: number;
    readonly url: unknown;
    readonly name: unknown;
}

/** As text, because the ID of an imported row can be too large for JavaScript. */
const StoredID = Schema.Struct({ id: Schema.String });

const browsers = storedTable("remote_browser", ["url", "name"]);

const MonitorRow = Schema.Struct({ id: Schema.Unknown, name: Schema.Unknown, own: Schema.Literals([0, 1]) });

const NAMED_MONITORS = 5;

/** Names the monitors of the account. Those of another account, as old databases may have, are only counted. */
function inUse(monitors: ReadonlyArray<typeof MonitorRow.Type>) {
    const own = monitors.filter((monitor) => monitor.own === 1);
    const others = monitors.length - own.length;
    const uses = own.slice(0, NAMED_MONITORS).map(({ id, name }) => String(name ?? `#${id}`));
    if (own.length > NAMED_MONITORS) {
        uses.push(`${own.length - NAMED_MONITORS} more`);
    }
    if (others > 0) {
        uses.push(`${others} of another account`);
    }
    const list = [uses.slice(0, -1).join(", "), ...uses.slice(-1)].filter(Boolean).join(" and ");
    return new RemoteBrowserInUse({
        message: `These monitors still use this remote browser: ${list}. Change them before you delete it.`,
    });
}

/** The remote browsers of each account. */
export class RemoteBrowserRepository extends Context.Service<
    RemoteBrowserRepository,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<RemoteBrowserEntry>, SqliteError>;
        add(input: RemoteBrowserInput, userID: number | null): Effect.Effect<number, SqliteError>;
        change(
            id: typeof SentID.Type,
            input: RemoteBrowserInput,
            userID: number | null
        ): Effect.Effect<number, RemoteBrowserNotFound | SqliteError>;
        /**
         * Refused while a browser monitor uses it, also a paused one: it would check from another place afterwards.
         * @returns The stored ID, which the client can have sent in another form
         */
        delete(
            id: typeof SentID.Type,
            userID: number | null
        ): Effect.Effect<string, RemoteBrowserInUse | RemoteBrowserNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/RemoteBrowserRepository") {
    static readonly layer = Layer.effect(
        RemoteBrowserRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            return RemoteBrowserRepository.of({
                list: Effect.fn("RemoteBrowserRepository.list")((userID: number | null) =>
                    browsers.find(sqlite, "user_id = ?", [userID])
                ),
                add: Effect.fn("RemoteBrowserRepository.add")(function* (
                    input: RemoteBrowserInput,
                    userID: number | null
                ) {
                    const [{ id }] = yield* sqlite.query(
                        IdRow,
                        "INSERT INTO remote_browser (user_id, name, url) VALUES (?, ?, ?) RETURNING id",
                        [userID, input.name, input.url]
                    );
                    return id;
                }),
                change: Effect.fn("RemoteBrowserRepository.change")(function* (
                    requested: typeof SentID.Type,
                    input: RemoteBrowserInput,
                    userID: number | null
                ) {
                    const [browser] = yield* sqlite.query(
                        IdRow,
                        "UPDATE remote_browser SET name = ?, url = ? WHERE id = ? AND user_id = ? RETURNING id",
                        [input.name, input.url, requested, userID]
                    );
                    if (browser === undefined) {
                        return yield* new RemoteBrowserNotFound({ message: "Remote browser not found" });
                    }
                    return browser.id;
                }),
                delete: Effect.fn("RemoteBrowserRepository.delete")((id: typeof SentID.Type, userID: number | null) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            const [browser] = yield* sqlite.query(
                                StoredID,
                                "SELECT CAST(id AS TEXT) AS id FROM remote_browser WHERE id = ? AND user_id = ?",
                                [id, userID]
                            );
                            if (browser === undefined) {
                                return yield* new RemoteBrowserNotFound({ message: "Remote Browser not found" });
                            }
                            const monitors = yield* sqlite.query(
                                MonitorRow,
                                `SELECT id, name, user_id IS ? AS own FROM monitor
                                 WHERE remote_browser = ? AND type = 'real-browser' ORDER BY id`,
                                [userID, id]
                            );
                            if (monitors.length > 0) {
                                return yield* inUse(monitors);
                            }
                            // Monitors that had this type before can still have it, and their form does not show it.
                            yield* sqlite.exec("UPDATE monitor SET remote_browser = NULL WHERE remote_browser = ?", [
                                id,
                            ]);
                            yield* sqlite.exec("DELETE FROM remote_browser WHERE id = ?", [id]);
                            return browser.id;
                        })
                    )
                ),
            });
        })
    );
}
