import dayjs from "dayjs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

/** The key does not exist or belongs to another account. */
export class ApiKeyNotFound extends Schema.TaggedError<ApiKeyNotFound>()("ApiKeyNotFound", {
    message: Schema.String,
}) {}

/** As a client sends it, with the hash of the key. The database refuses what it cannot store. */
export interface ApiKeyInput {
    readonly name?: unknown;
    readonly active?: unknown;
    readonly expires?: unknown;
}

/** What an account sees of its keys. It never contains the hash. */
export interface ApiKeyEntry {
    readonly id: number;
    readonly name: unknown;
    readonly userID: unknown;
    readonly createdDate: unknown;
    readonly active: unknown;
    readonly expires: unknown;
    readonly status: "active" | "expired" | "inactive";
}

const keys = storedTable("api_key", ["name", "user_id", "created_date", "active", "expires"]);

/** An expiry that nobody can read never comes. */
function statusOf({ active, expires }: { active: unknown; expires: unknown }, now: number): ApiKeyEntry["status"] {
    const expiry = dayjs(typeof expires === "number" ? expires : String(expires));
    if (expiry.valueOf() < now) {
        return "expired";
    }
    return active ? "active" : "inactive";
}

/** The API keys of each account. */
export class ApiKeys extends Context.Service<
    ApiKeys,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<ApiKeyEntry>, SqliteError>;
        add(input: ApiKeyInput, hash: string, userID: number | null): Effect.Effect<number, SqliteError>;
        setActive(
            id: number,
            active: boolean,
            userID: number | null
        ): Effect.Effect<void, ApiKeyNotFound | SqliteError>;
        delete(id: number, userID: number | null): Effect.Effect<void, ApiKeyNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/ApiKeys") {
    static readonly layer = Layer.effect(
        ApiKeys,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            /** Runs a statement that returns the ID of each key that it changed. */
            const changeOwn = Effect.fnUntraced(function* (sql: string, params: Array<unknown>) {
                const changed = yield* sqlite.getAll(IdRow, sql, params);
                if (changed.length === 0) {
                    return yield* new ApiKeyNotFound({ message: "You do not own this API key." });
                }
            });

            return ApiKeys.of({
                list: Effect.fn("ApiKeys.list")(function* (userID: number | null) {
                    const rows = yield* keys.find(sqlite, "user_id = ?", [userID]);
                    const now = yield* Clock.currentTimeMillis;
                    return rows.map((row) => ({
                        id: row.id,
                        name: row.name,
                        userID: row.user_id,
                        createdDate: row.created_date,
                        active: row.active,
                        expires: row.expires,
                        status: statusOf(row, now),
                    }));
                }),
                add: Effect.fn("ApiKeys.add")(function* (input: ApiKeyInput, hash: string, userID: number | null) {
                    const [{ id }] = yield* sqlite.getAll(
                        IdRow,
                        "INSERT INTO api_key (key, name, user_id, active, expires) VALUES (?, ?, ?, ?, ?) RETURNING id",
                        [hash, input.name, userID, input.active, input.expires]
                    );
                    return id;
                }),
                setActive: Effect.fn("ApiKeys.setActive")((id: number, active: boolean, userID: number | null) =>
                    changeOwn("UPDATE api_key SET active = ? WHERE id = ? AND user_id = ? RETURNING id", [
                        active,
                        id,
                        userID,
                    ])
                ),
                delete: Effect.fn("ApiKeys.delete")((id: number, userID: number | null) =>
                    changeOwn("DELETE FROM api_key WHERE id = ? AND user_id = ? RETURNING id", [id, userID])
                ),
            });
        })
    );
}
