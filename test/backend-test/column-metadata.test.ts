import { Database } from "bun:sqlite";
import { expect, onTestFinished, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { addColumnIfMissing } from "@/db/schema/migration-helpers";
import { Sqlite } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";

const openStore = async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-column-metadata-"));
    const sqlitePath = path.join(directory, "kuma.db");
    new Database(sqlitePath).run("CREATE TABLE tag (id INTEGER PRIMARY KEY, name TEXT, color TEXT)");
    const store = new SQLiteStore({ modelMapping: {} });
    onTestFinished(async () => {
        await store.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    await store.connect({ sqlitePath, templatePath: path.join(process.cwd(), "out/kuma.db"), testMode: true });
    return store;
};

const addColumn = (store: SQLiteStore, column: string, type: string) =>
    Effect.runPromise(addColumnIfMissing("tag", column, type).pipe(Effect.provide(Sqlite.layerFromStore(store))));

test("an upgrade refuses a column type that is more than a type", async () => {
    const store = await openStore();
    const before = await store.getAll("PRAGMA table_info(tag)");
    for (const [type, message] of [
        [" ", "Column type must be a non-empty string"],
        ["TEXT; DROP TABLE tag", "Column type contains disallowed SQL fragments"],
        ["TEXT -- x", "Column type contains disallowed SQL fragments"],
        ["TEXT /* x */", "Column type contains disallowed SQL fragments"],
        ["TEXT = 1", "Column type contains disallowed characters"],
    ]) {
        const refusal = await addColumn(store, "extra", type).then(() => null, String);
        expect([type, refusal]).toEqual([type, `Error: ${message}`]);
    }
    expect(await store.getAll("PRAGMA table_info(tag)")).toEqual(before);

    await addColumn(store, "extra", "VARCHAR(255) NOT NULL DEFAULT '[]'");
    expect(await store.getAll("PRAGMA table_info(tag)")).toHaveLength(before.length + 1);
});
