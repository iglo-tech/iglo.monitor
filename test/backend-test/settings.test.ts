import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSettings } from "@/../test/settings";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const MINUTE = 60_000;

let directory: string;
let store: SQLiteStore;
let settings: ReturnType<typeof makeSettings>;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-settings-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("DELETE FROM setting");
    settings = makeSettings(store);
});

afterEach(async () => {
    jest.useRealTimers();
    await settings.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const insert = (key: string, value: string | null, type: string | null = null) =>
    store.exec("INSERT INTO setting (key, value, type) VALUES (?, ?, ?)", [key, value, type]);
const overwrite = (key: string, value: string) =>
    store.exec("UPDATE setting SET value = ? WHERE key = ?", [value, key]);
const rows = () => store.getAll("SELECT key, value, type FROM setting ORDER BY key");

describe("get", () => {
    test.each([
        ['"text"', "text"],
        ["false", false],
        ["[7,14]", [7, 14]],
        ['{"a":{"b":null}}', { a: { b: null } }],
        ["null", null],
        [null, null],
        ["5", 5],
        ["not JSON", "not JSON"],
        ["", ""],
    ])("reads the stored %p", async (stored, value) => {
        await insert("key", stored);

        expect(await settings.get("key")).toEqual(value);
        expect(await settings.get("key")).toEqual(value);
    });

    test("a missing setting is null, and that is remembered as well", async () => {
        expect(await settings.get("key")).toBeNull();
        await insert("key", "1");
        expect(await settings.get("key")).toBeNull();
    });

    test("a value that is not JSON is read again each time", async () => {
        await insert("key", "first text");
        expect(await settings.get("key")).toBe("first text");
        await overwrite("key", "second text");
        expect(await settings.get("key")).toBe("second text");
    });

    test("a value is remembered for one to two minutes", async () => {
        jest.useFakeTimers();
        await insert("key", "1");
        expect(await settings.get("key")).toBe(1);
        await overwrite("key", "2");

        jest.advanceTimersByTime(MINUTE);
        expect(await settings.get("key")).toBe(1);
        jest.advanceTimersByTime(MINUTE);
        expect(await settings.get("key")).toBe(2);
    });

    test("fails with the error of the store", async () => {
        const failure = new Error("the database cannot be read");
        using _read = spyOn(store, "getCell").mockRejectedValue(failure);
        using _readAll = spyOn(store, "getAll").mockRejectedValue(failure);

        expect(await settings.get("key").catch((error_: unknown) => error_)).toBe(failure);
        expect(await settings.getSettings("general").catch((error_: unknown) => error_)).toBe(failure);
    });
});

describe("set", () => {
    test("adds a setting, and changes its value and type", async () => {
        await settings.set("key", [1], "general");
        expect(await rows()).toEqual([{ key: "key", value: "[1]", type: "general" }]);
        await settings.set("key", "text");
        expect(await rows()).toEqual([{ key: "key", value: '"text"', type: null }]);
    });

    test("the next read gets the new value", async () => {
        expect(await settings.get("key")).toBeNull();
        await settings.set("key", 1);
        expect(await settings.get("key")).toBe(1);
        await settings.set("key", 2);
        expect(await settings.get("key")).toBe(2);
    });

    test("without a value it stores nothing, not the last value", async () => {
        await settings.set("new", undefined);
        await settings.set("changed", 1);
        await settings.set("changed", undefined);
        expect(await rows()).toEqual([
            { key: "changed", value: null, type: null },
            { key: "new", value: null, type: null },
        ]);
    });
});

describe("the settings of one type", () => {
    test("are read together, without the others and past the memory", async () => {
        await insert("number", "1", "general");
        await insert("text", "not JSON", "general");
        await insert("empty", null, "general");
        await insert("other", "2", "special");
        await insert("untyped", "3");
        expect(await settings.getSettings("general")).toEqual({ number: 1, text: "not JSON", empty: null });

        expect(await settings.get("number")).toBe(1);
        await overwrite("number", "4");
        expect(await settings.getSettings("general")).toMatchObject({ number: 4 });
        expect(await settings.get("number")).toBe(1);
        expect(await settings.getSettings("missing")).toEqual({});
    });

    test("are stored together, and a key of another type is left alone", async () => {
        await insert("changed", "1", "general");
        await insert("other", "2", "special");
        await insert("untyped", "3");
        expect(await settings.get("changed")).toBe(1);

        await settings.setSettings("general", { changed: 5, added: { a: 1 }, other: 6, untyped: 7 });

        expect(await rows()).toEqual([
            { key: "added", value: '{"a":1}', type: "general" },
            { key: "changed", value: "5", type: "general" },
            { key: "other", value: "2", type: "special" },
            { key: "untyped", value: "3", type: null },
        ]);
        expect(await settings.get("changed")).toBe(5);
        expect(await settings.get("added")).toEqual({ a: 1 });
        expect(await settings.get("other")).toBe(2);
    });
});
