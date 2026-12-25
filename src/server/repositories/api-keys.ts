import dayjs from "dayjs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { SentID } from "@/server/monitor-id";
import { findsRow, IdRow, storedTable } from "@/server/repositories/stored-table";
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
export class ApiKeyRepository extends Context.Service<
    ApiKeyRepository,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<ApiKeyEntry>, SqliteError>;
        add(input: ApiKeyInput, hash: string, userID: number | null): Effect.Effect<number, SqliteError>;
        setActive(
            id: typeof SentID.Type,
            active: boolean,
            userID: number | null
        ): Effect.Effect<void, ApiKeyNotFound | SqliteError>;
        delete(id: typeof SentID.Type, userID: number | null): Effect.Effect<void, ApiKeyNotFound | SqliteError>;
    }
>()("iglo.monitor/repositories/ApiKeyRepository") {
    static readonly layer = Layer.effect(
        ApiKeyRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            const changeOwn = Effect.fnUntraced(function* (sql: string, params: Array<unknown>) {
                if (!(yield* findsRow(sqlite, sql, params))) {
                    return yield* new ApiKeyNotFound({ message: "You do not own this API key." });
                }
            });

            return ApiKeyRepository.of({
                list: Effect.fn("ApiKeyRepository.list")(function* (userID: number | null) {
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
                add: Effect.fn("ApiKeyRepository.add")(function* (
                    input: ApiKeyInput,
                    hash: string,
                    userID: number | null
                ) {
                    const [{ id }] = yield* sqlite.query(
                        IdRow,
                        "INSERT INTO api_key (key, name, user_id, active, expires) VALUES (?, ?, ?, ?, ?) RETURNING id",
                        [hash, input.name, userID, input.active, input.expires]
                    );
                    return id;
                }),
                setActive: Effect.fn("ApiKeyRepository.setActive")(
                    (id: typeof SentID.Type, active: boolean, userID: number | null) =>
                        changeOwn("UPDATE api_key SET active = ? WHERE id = ? AND user_id = ? RETURNING 1 AS found", [
                            active,
                            id,
                            userID,
                        ])
                ),
                delete: Effect.fn("ApiKeyRepository.delete")((id: typeof SentID.Type, userID: number | null) =>
                    changeOwn("DELETE FROM api_key WHERE id = ? AND user_id = ? RETURNING 1 AS found", [id, userID])
                ),
            });
        })
    );
}
