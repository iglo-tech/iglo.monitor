import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { findsRow, IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class RemoteBrowserNotFound extends Schema.TaggedError<RemoteBrowserNotFound>()("RemoteBrowserNotFound", {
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

const browsers = storedTable("remote_browser", ["url", "name"]);

/** The remote browsers of each account. */
export class RemoteBrowserRepository extends Context.Service<
    RemoteBrowserRepository,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<RemoteBrowserEntry>, SqliteError>;
        add(input: RemoteBrowserInput, userID: number | null): Effect.Effect<number, SqliteError>;
        change(
            id: number,
            input: RemoteBrowserInput,
            userID: number | null
        ): Effect.Effect<number, RemoteBrowserNotFound | SqliteError>;
        /** Its monitors use the local browser afterwards. */
        delete(id: number, userID: number | null): Effect.Effect<void, RemoteBrowserNotFound | SqliteError>;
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
                    requested: number,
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
                delete: Effect.fn("RemoteBrowserRepository.delete")((id: number, userID: number | null) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            const own = "SELECT 1 AS found FROM remote_browser WHERE id = ? AND user_id = ?";
                            if (!(yield* findsRow(sqlite, own, [id, userID]))) {
                                return yield* new RemoteBrowserNotFound({ message: "Remote Browser not found" });
                            }
                            yield* sqlite.exec("UPDATE monitor SET remote_browser = NULL WHERE remote_browser = ?", [
                                id,
                            ]);
                            yield* sqlite.exec("DELETE FROM remote_browser WHERE id = ?", [id]);
                        })
                    )
                ),
            });
        })
    );
}
