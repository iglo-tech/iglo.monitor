import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { findColumnTypeProblem } from "@/db/schema/column-metadata";
import { Sqlite } from "@/server/services/sqlite";

const Named = Schema.Struct({ name: Schema.String });

const hasObject = Effect.fnUntraced(function* (type: "table" | "index", name: string) {
    const sqlite = yield* Sqlite;
    const found = yield* sqlite.getAll(Named, "SELECT name FROM sqlite_master WHERE type = ? AND name = ?", [
        type,
        name,
    ]);
    return found.length > 0;
});

export const hasTable = (table: string) => hasObject("table", table);

export const hasColumn = Effect.fnUntraced(function* (table: string, column: string) {
    const sqlite = yield* Sqlite;
    const columns = yield* sqlite.getAll(Named, `PRAGMA table_info("${table}")`);
    return columns.some(({ name }) => name === column);
});

export const addColumnIfMissing = Effect.fnUntraced(function* (table: string, column: string, type: string) {
    if (yield* hasColumn(table, column)) {
        return;
    }
    const problem = findColumnTypeProblem(type);
    if (problem !== null) {
        return yield* Effect.die(new Error(problem));
    }
    const sqlite = yield* Sqlite;
    yield* sqlite.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${type}`);
});

export const createIndexIfMissing = Effect.fnUntraced(function* (sql: string, indexName: string) {
    if (yield* hasObject("index", indexName)) {
        return;
    }
    const sqlite = yield* Sqlite;
    yield* sqlite.exec(sql);
});
