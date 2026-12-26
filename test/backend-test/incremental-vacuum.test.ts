import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { incrementalVacuum } from "@/server/jobs/incremental-vacuum";
import { layerLoggingWith } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";

let directory: string;
let store: SQLiteStore;
let logged: Array<string>;

const pragma = async (name: string) => Number(await store.getCell(`PRAGMA ${name}`));

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-vacuum-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    logged = [];
});

afterEach(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const runJob = () =>
    Effect.runPromise(
        incrementalVacuum.pipe(
            Effect.provide(
                Layer.merge(
                    Sqlite.layerFromStore(store),
                    layerLoggingWith((module, level, ...parts) => void logged.push([level, module, ...parts].join(" ")))
                )
            )
        )
    );

/** Fills pages of the database and frees them again. */
async function freePages() {
    await store.exec("CREATE TABLE filler (text TEXT)");
    await store.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO filler SELECT hex(randomblob(2000)) FROM n"
    );
    await store.exec("DELETE FROM filler");
}

test("a new database keeps its free pages", async () => {
    await freePages();
    const free = await pragma("freelist_count");
    expect(free).toBeGreaterThan(400);
    await runJob();
    // Bug #633: the store asks for `auto_vacuum`, but a database that has tables gets it only with a `VACUUM`.
    expect(await pragma("auto_vacuum")).toBe(0);
    expect(await pragma("freelist_count")).toBe(free);
});

test("after a VACUUM, each run gives at most 200 free pages back, until none is left", async () => {
    await store.exec("VACUUM");
    expect(await pragma("auto_vacuum")).toBe(2);
    await freePages();
    const free = await pragma("freelist_count");
    const pages = await pragma("page_count");
    expect(free).toBeGreaterThan(400);
    await runJob();
    expect(await pragma("freelist_count")).toBe(free - 200);
    expect(await pragma("page_count")).toBe(pages - 200);
    for (let run = 0; run < Math.ceil(free / 200); run++) {
        await runJob();
    }
    expect(await pragma("freelist_count")).toBe(0);
    expect(logged.filter((line) => line.startsWith("error"))).toEqual([]);
});

test("the changes in the log of the database are in its file afterwards", async () => {
    await store.exec("INSERT INTO setting (key, value) VALUES ('vacuum-test', '1')");
    await runJob();
    // Without the log, only what is in the file itself can be read.
    const copy = path.join(directory, "copy.db");
    fs.copyFileSync(path.join(directory, "kuma.db"), copy);
    using database = new Database(copy);
    expect(database.query("SELECT value FROM setting WHERE key = 'vacuum-test'").get()).toEqual({ value: "1" });
});

test("a failure is logged and does not reach the schedule", async () => {
    const failing = spyOn(store, "exec").mockRejectedValue(new Error("disk I/O error"));
    try {
        await runJob();
    } finally {
        failing.mockRestore();
    }
    expect(logged.filter((line) => line.startsWith("error"))).toEqual([
        "error incrementalVacuum Failed: disk I/O error",
    ]);
});
