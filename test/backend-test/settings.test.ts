import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeSettings } from "@/../test/settings";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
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

/** Moves the fake clock, and lets the code that waited for it run to its next wait. */
const realImmediate = setImmediate;
async function pass(time: number) {
    jest.advanceTimersByTime(time);
    await new Promise<void>((resolve) => {
        realImmediate(resolve);
    });
}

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

        // The cleaner sets its timer only now.
        await pass(0);
        await pass(MINUTE);
        expect(await settings.get("key")).toBe(1);
        await pass(MINUTE);
        expect(await settings.get("key")).toBe(2);
    });

    test("nothing keeps running after the services are disposed", async () => {
        jest.useFakeTimers();
        const other = makeSettings(store);
        await other.get("key");
        await pass(0);
        const running = jest.getTimerCount();
        await other.dispose();
        expect(jest.getTimerCount()).toBe(running - 1);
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

describe("a change", () => {
    test("of a missing setting can happen twice at the same time", async () => {
        await Promise.all([settings.set("key", 1, "general"), settings.set("key", 2, "general")]);
        expect(await rows()).toEqual([{ key: "key", value: "2", type: "general" }]);
        expect(await settings.get("key")).toBe(2);
    });

    test("stores all settings or none", async () => {
        await insert("changed", "1", "general");
        await store.exec(`CREATE TRIGGER refuse BEFORE INSERT ON setting WHEN NEW.key = 'refused'
            BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`);
        const before = await rows();

        const outcome = await settings
            .setSettings("general", { changed: 2, added: 3, refused: 4 })
            .catch((error_: unknown) => error_);
        expect(outcome).toMatchObject({ message: "refused by the test" });
        expect(await rows()).toEqual(before);
        expect(await settings.get("changed")).toBe(1);
    });

    test("that is refused says why and keeps what is remembered", async () => {
        await insert("key", "1", "general");
        expect(await settings.get("key")).toBe(1);
        await overwrite("key", "2");
        await store.exec("PRAGMA busy_timeout = 0");
        using other = new Database(path.join(directory, "kuma.db"));
        other.run("BEGIN IMMEDIATE");

        for (const change of [settings.set("key", 3), settings.setSettings("general", { key: 3 })]) {
            expect(await change.catch((error_: unknown) => error_)).toMatchObject({
                message: "Another program is using the database. Try again.",
            });
        }
        other.run("ROLLBACK");
        expect(await store.getCell("SELECT value FROM setting")).toBe("2");
        expect(await settings.get("key")).toBe(1);
    });

    test.each(["set", "setSettings"] as const)("is not hidden by a read that began before it: %s", async (method) => {
        await insert("key", "1", "general");
        const { promise: stored, resolve: finishRead } = Promise.withResolvers<void>();
        const slowRead = spyOn(store, "getAll").mockImplementationOnce(async (sql, params) => {
            slowRead.mockRestore();
            const result = await store.getAll(sql, params);
            await stored;
            return result;
        });
        const read = settings.get("key");

        await (method === "set" ? settings.set("key", 2, "general") : settings.setSettings("general", { key: 2 }));
        finishRead();
        expect(await read).toBe(1);
        expect(await settings.get("key")).toBe(2);
    });
});

test("a save tells its caller in one step with the commit", async () => {
    await insert("key", "1", "general");
    expect(await settings.get("key")).toBe(1);
    using other = new Database(path.join(directory, "kuma.db"));
    const steps: Array<unknown> = [];
    const reads: Array<Promise<unknown>> = [];
    const commit = spyOn(store, "transact").mockImplementation((body, signal) => {
        commit.mockRestore();
        return store.transact((transaction) => {
            const outcome = body(transaction);
            queueMicrotask(() => steps.push("the first code after the commit"));
            return outcome;
        }, signal);
    });
    await settings.setSettings(
        "general",
        { key: 2 },
        {
            onStored: () => {
                steps.push(other.query("SELECT value FROM setting").get());
                reads.push(settings.get("key"));
            },
        }
    );

    expect(steps).toEqual([{ value: "2" }, "the first code after the commit"]);
    expect(await Promise.all(reads)).toEqual([2]);
});

test("a save can be refused by the value that is stored at that moment", async () => {
    await insert("key", "1", "general");
    expect(await settings.get("key")).toBe(1);
    await overwrite("key", "2");
    const refusal = new Error("not now");
    const checked: Array<unknown> = [];
    const refuse = (stored: unknown) => {
        checked.push(stored);
        return refusal;
    };
    const onStored = jest.fn();

    const outcome = await settings
        .setSettings("general", { key: 3 }, { check: { key: "key", refuse }, onStored })
        .catch((error_: unknown) => error_);
    expect(outcome).toBe(refusal);
    expect(checked).toEqual([2]);
    expect(onStored).not.toHaveBeenCalled();
    expect(await rows()).toEqual([{ key: "key", value: "2", type: "general" }]);
});

test("a save that is refused tells its caller only that", async () => {
    await store.exec("CREATE TRIGGER refuse BEFORE INSERT ON setting BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const onStored = jest.fn();
    const outcome = await settings.setSettings("general", { key: 1 }, { onStored }).catch((error_: unknown) => error_);
    expect(outcome).toMatchObject({ message: "refused" });
    expect(onStored).not.toHaveBeenCalled();
});

/** Changes a remembered setting and reads it, in a transaction that then ends as `end` says. */
const changeInTransaction = (end: Effect.Effect<void, string>) =>
    Effect.gen(function* () {
        const { transaction } = yield* Sqlite;
        const { read, set } = yield* SettingsStore;
        const before = yield* read("key");
        const inside = yield* transaction(
            Effect.gen(function* () {
                yield* set("key", 3, "general");
                const value = yield* read("key");
                yield* end;
                return value;
            })
        ).pipe(Effect.catch(() => Effect.succeed("undone")));
        return { before, inside, after: yield* read("key") };
    }).pipe(
        Effect.provide(SettingsStore.layer.pipe(Layer.provideMerge(Sqlite.layerFromStore(store)))),
        Effect.runPromise
    );

describe("inside a transaction of another service", () => {
    test("a change that is undone is not remembered", async () => {
        await insert("key", "2", "general");
        expect(await changeInTransaction(Effect.fail("no"))).toEqual({ before: 2, inside: "undone", after: 2 });
    });

    test("a change that is stored is seen inside and after it", async () => {
        await insert("key", "2", "general");
        expect(await changeInTransaction(Effect.void)).toEqual({ before: 2, inside: 3, after: 3 });
    });
});

test("two saves in one transaction show only their last values", async () => {
    await insert("first", "1", "general");
    await insert("second", "1", "general");
    const seen: Array<Promise<unknown>> = [];
    await Effect.gen(function* () {
        const { transaction } = yield* Sqlite;
        const { read, setAll } = yield* SettingsStore;
        const readBoth = () => {
            const second = Effect.runPromise(read("second"));
            seen.push(Effect.runPromise(read("first")).then(async (first) => [first, await second]));
        };
        yield* Effect.all([read("first"), read("second")]);
        yield* transaction(
            Effect.andThen(
                setAll("general", { first: 2 }, { onStored: readBoth }),
                setAll("general", { second: 3 }, { onStored: readBoth })
            )
        );
        yield* Effect.promise(() => Promise.all(seen));
        seen.push(Effect.runPromise(Effect.all([read("first"), read("second")])));
        yield* Effect.promise(() => Promise.all(seen));
    }).pipe(
        Effect.provide(SettingsStore.layer.pipe(Layer.provideMerge(Sqlite.layerFromStore(store)))),
        Effect.runPromise
    );
    expect(await Promise.all(seen)).toEqual([
        [2, 3],
        [2, 3],
        [2, 3],
    ]);
});

test("binary data that is not JSON is returned as it is", async () => {
    await store.exec("INSERT INTO setting (key, value, type) VALUES ('key', X'0102', 'general')");
    expect(await settings.get("key")).toEqual(new Uint8Array([1, 2]));
    expect(await settings.getSettings("general")).toEqual({ key: new Uint8Array([1, 2]) });
});

test("clearing the memory shows a database that was replaced", async () => {
    await insert("key", "1");
    expect(await settings.get("key")).toBe(1);
    await overwrite("key", "2");
    await settings.clearCache();
    expect(await settings.get("key")).toBe(2);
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
