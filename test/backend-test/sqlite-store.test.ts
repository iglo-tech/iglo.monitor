import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SQLiteStore } from "@/server/sqlite-store";

const TEMPLATE = path.join(process.cwd(), "out/kuma.db");

let directory: string;
let sqlitePath: string;
let store: SQLiteStore;

const connect = () => store.connect({ sqlitePath, templatePath: TEMPLATE, testMode: true });
/** Reads the file as another program does. */
const storedRows = (table: string) => {
    const observer = new Database(sqlitePath, { readonly: true });
    try {
        return observer.query(`SELECT * FROM ${table}`).all();
    } finally {
        observer.close();
    }
};

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-store-"));
    sqlitePath = path.join(directory, "kuma.db");
    store = new SQLiteStore();
    await connect();
});

afterEach(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

test("keeps the SQLite core bundle outside domain and runtime boundaries", async () => {
    const build = await Bun.build({
        entrypoints: [path.join(process.cwd(), "src/server/sqlite-store.ts")],
        metafile: true,
        target: "bun",
    });
    expect(Object.keys(build.metafile?.inputs ?? {})).toEqual(["src/server/sqlite-store.ts"]);
});

test("does not expose the raw SQLite connection", () => {
    expect("db" in store).toBe(false);
});

test("a new database is a copy of the template, and an existing one is kept", async () => {
    expect(await store.hasTable("monitor")).toBe(true);
    await store.exec("CREATE TABLE kept (id INTEGER)");
    await store.close();
    await connect();
    expect(await store.hasTable("kept")).toBe(true);
    expect(await store.hasTable("missing")).toBe(false);
});

test("reads rows, one row, one value and one column", async () => {
    await store.exec("CREATE TABLE probe (id INTEGER, name TEXT)");
    await store.exec("INSERT INTO `probe` VALUES (?, ?), (2, NULL)", [1, "a"]);
    const sql = "SELECT id, name FROM `probe` ORDER BY id";
    expect(await store.getAll(sql)).toEqual([
        { id: 1, name: "a" },
        { id: 2, name: null },
    ]);
    expect(await store.getRow(sql)).toEqual({ id: 1, name: "a" });
    expect(await store.getCell(sql)).toBe(1);
    expect(await store.getCol(sql)).toEqual([1, 2]);
    const none = "SELECT name FROM probe WHERE id = ?";
    expect([await store.getRow(none, [3]), await store.getCell(none, [3])]).toEqual([null, null]);
});

test("a table that does not exist has no rows, but cannot be written", async () => {
    const sql = "SELECT * FROM missing";
    expect([await store.getAll(sql), await store.getRow(sql), await store.getCell(sql)]).toEqual([[], null, null]);
    expect(await store.getCol(sql)).toEqual([]);
    await expect(store.exec("DELETE FROM missing")).rejects.toThrow("no such table");
    await expect(store.getAll("SELECT missing FROM monitor")).rejects.toThrow("no such column");
});

test("a closed store refuses every call, and closing it again does nothing", async () => {
    await store.close();
    expect(store.isOpen()).toBe(false);
    await expect(store.exec("SELECT 1")).rejects.toThrow("SQLite database is closed");
    await expect(store.transact(() => ({ commit: true, result: null }))).rejects.toThrow("SQLite database is closed");
    await store.close();
});

test("a transaction that can be neither stored nor undone closes the connection for good", async () => {
    await store.exec("CREATE TABLE probe (id INTEGER)");
    await store.close();
    store = new SQLiteStore({
        databaseFactory(file, options) {
            const db = new Database(file, options);
            return {
                query: db.query.bind(db),
                run(sql: string) {
                    if (sql === "COMMIT" || sql === "ROLLBACK") {
                        throw new Error(`forced ${sql} failure`);
                    }
                    return db.run(sql);
                },
                close: db.close.bind(db),
                get inTransaction() {
                    return db.inTransaction;
                },
            };
        },
    });
    await connect();
    const write = store.transact((transaction) => {
        transaction.exec("INSERT INTO probe VALUES (1)");
        return { commit: true, result: null };
    });
    await expect(write).rejects.toThrow("forced COMMIT failure");

    expect(store.isOpen()).toBe(false);
    await expect(store.getCell("SELECT 1")).rejects.toThrow("quarantined");
    await expect(store.transact(() => ({ commit: true, result: null }))).rejects.toThrow("quarantined");
    await expect(connect()).rejects.toThrow("quarantined");
    expect(storedRows("probe")).toEqual([]);
});
