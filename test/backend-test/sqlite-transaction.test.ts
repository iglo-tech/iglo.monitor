import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { log } from "@/server/logger";
import { Sqlite, SqliteError } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";

// A deadlock must show up as a failure of its test, not as a gate that never ends.
const TIME_LIMIT = 5000;

type Faults = { commit?: boolean; endedCommit?: boolean; rollback?: boolean };

const Row = Schema.Struct({ id: Schema.Int });

/** Stands for any service that a transaction calls without knowing about the transaction. */
class Notes extends Context.Service<Notes, { add(id: number): Effect.Effect<void> }>()("test/Notes") {
    static readonly layer = Layer.effect(
        Notes,
        Effect.map(Sqlite, (sqlite) => ({
            add: (id: number) => Effect.orDie(sqlite.exec("INSERT INTO note VALUES (?)", [id])),
        }))
    );
}

let directory: string;
let store: SQLiteStore;
let faults: Faults;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-sqlite-transaction-"));
    faults = {};
    store = new SQLiteStore({
        databaseFactory(sqlitePath, options) {
            const db = new Database(sqlitePath, options);
            return {
                query: db.query.bind(db),
                run(sql: string) {
                    if (sql === "COMMIT" && faults.endedCommit) {
                        db.run("ROLLBACK");
                        throw new Error("forced full disk");
                    }
                    if ((sql === "COMMIT" && faults.commit) || (sql === "ROLLBACK" && faults.rollback)) {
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
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("CREATE TABLE note (id INTEGER PRIMARY KEY)");
});

afterEach(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const run = <A, E>(effect: Effect.Effect<A, E, Sqlite | Notes>) =>
    Effect.runPromiseExit(Effect.provide(effect, Notes.layer.pipe(Layer.provideMerge(Sqlite.layerFromStore(store)))));
const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) => Sqlite.use((sqlite) => sqlite.transaction(effect));
const read = <A, E, R>(effect: Effect.Effect<A, E, R>) => Sqlite.use((sqlite) => sqlite.readTransaction(effect));
const add = (id: number) => Notes.use((notes) => notes.add(id));
const stored = () => store.getCol("SELECT id FROM note ORDER BY id");
/** An error of the store that the effect expects, not a defect. */
const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
    const failure = Exit.isFailure(exit) && !Exit.hasDies(exit) ? Cause.squash(exit.cause) : undefined;
    return failure instanceof SqliteError ? failure.message : undefined;
};
const messageOf = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "succeeded";

describe("commit and rollback", () => {
    test("stores the writes of every service it calls, and reads them before the commit", async () => {
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    yield* add(1);
                    yield* add(2);
                    return yield* Sqlite.use((sqlite) => sqlite.getAll(Row, "SELECT id FROM note"));
                })
            )
        );
        expect(exit).toEqual(Exit.succeed([{ id: 1 }, { id: 2 }]));
        expect(await stored()).toEqual([1, 2]);
    });

    test.each([
        ["an expected failure", Effect.fail("refused"), "refused"],
        ["a defect", Effect.die(new Error("bug")), "Error: bug"],
        ["an interruption from inside", Effect.interrupt, "interrupt"],
    ])("%s undoes everything and reaches the caller", async (_name, end, message) => {
        const exit = await run(transaction(Effect.andThen(add(1), end)));
        expect(messageOf(exit).toLowerCase()).toContain(message.toLowerCase());
        expect(await stored()).toEqual([]);
        expect(await run(add(2))).toEqual(Exit.void);
    });

    test("a failed nested transaction undoes only its own writes when the outer one handles it", async () => {
        const nested = transaction(Effect.andThen(add(2), Effect.fail("refused")));
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    yield* add(1);
                    yield* Effect.ignore(nested);
                    yield* transaction(transaction(add(3)));
                })
            )
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(await stored()).toEqual([1, 3]);
    });

    test("a failure after a nested transaction undoes that one too", async () => {
        await run(transaction(Effect.andThen(transaction(add(1)), Effect.fail("refused"))));
        expect(await stored()).toEqual([]);
    });

    test("nested transactions of concurrent fibers do not mix, also when the fibers yield", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => index + 1);
        const nested = (id: number) =>
            transaction(
                Effect.gen(function* () {
                    yield* add(id);
                    yield* Effect.yieldNow;
                    yield* Effect.forEach(Array.from({ length: 1000 }), () => Effect.void, { discard: true });
                    return yield* id % 2 === 0 ? Effect.fail("even") : Effect.void;
                })
            );
        const exit = await run(
            transaction(Effect.forEach(ids, (id) => Effect.ignore(nested(id)), { concurrency: 20, discard: true }))
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(await stored()).toEqual(ids.filter((id) => id % 2 === 1));
    });

    test("a failed commit undoes everything and the store stays usable", async () => {
        faults.commit = true;
        const exit = await run(transaction(add(1)));
        faults.commit = false;
        expect(messageOf(exit)).toContain("forced COMMIT failure");
        expect(await stored()).toEqual([]);
        expect(await run(transaction(add(2)))).toEqual(Exit.void);
    });

    test("afterCommit runs once the whole transaction is stored, and only for writes that stay", async () => {
        const calls: Array<string> = [];
        const note = (name: string) =>
            Sqlite.use((sqlite) =>
                sqlite.afterCommit(() => {
                    calls.push(name);
                })
            );
        const inTransaction = Sqlite.use((sqlite) => sqlite.inTransaction);

        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    yield* note("outer");
                    yield* transaction(note("nested"));
                    yield* Effect.ignore(transaction(Effect.andThen(note("undone"), Effect.fail("refused"))));
                    expect(calls).toEqual([]);
                    return yield* inTransaction;
                })
            )
        );
        expect(exit).toEqual(Exit.succeed(true));
        expect(calls).toEqual(["outer", "nested"]);

        await run(transaction(Effect.andThen(transaction(note("undone")), Effect.fail("refused"))));
        faults.commit = true;
        await run(transaction(Effect.andThen(add(1), note("not committed"))));
        faults.commit = false;
        expect(calls).toEqual(["outer", "nested"]);

        await run(note("outside"));
        expect(calls).toEqual(["outer", "nested", "outside"]);
        expect(await run(inTransaction)).toEqual(Exit.succeed(false));
    });

    test("a failure after the commit changes neither the result nor the work after it", async () => {
        const logged = spyOn(log, "error").mockImplementation(() => {});
        const last = jest.fn();
        const fail = jest.fn(() => {
            throw new Error("no more work");
        });
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    const { afterCommit } = yield* Sqlite;
                    yield* add(1);
                    yield* afterCommit(fail);
                    yield* afterCommit(last);
                    return "stored";
                })
            )
        );
        const messages = logged.mock.calls;
        logged.mockRestore();

        expect(exit).toEqual(Exit.succeed("stored"));
        expect(await stored()).toEqual([1]);
        expect(last).toHaveBeenCalledTimes(1);
        expect(messages).toEqual([["sqlite", "The work after a commit failed: no more work"]]);
    });

    test("a failed commit that cannot be undone closes the connection for good", async () => {
        faults = { commit: true, rollback: true };
        expect(messageOf(await run(transaction(add(1))))).toContain("forced COMMIT failure");
        expect(messageOf(await run(transaction(add(2))))).toContain("quarantined");
        expect(store.isOpen()).toBe(false);
    });

    test("a refused transaction that cannot be undone closes the connection for good, after its result", async () => {
        faults.rollback = true;
        const refused = store.transact((notes) => {
            notes.exec("INSERT INTO note VALUES (1)");
            return { commit: false, result: "refused" };
        });
        expect(await refused).toBe("refused");
        expect(store.isOpen()).toBe(false);
        expect(await stored().catch(String)).toContain("quarantined");
    });

    test("a body that throws and cannot be undone closes the connection for good", async () => {
        faults.rollback = true;
        const failed = store.transact((notes) => {
            notes.exec("INSERT INTO note VALUES (1)");
            throw new Error("bug in the body");
        });
        expect(await failed.catch(String)).toContain("bug in the body");
        expect(store.isOpen()).toBe(false);
        using observer = new Database(path.join(directory, "kuma.db"), { readonly: true });
        expect(observer.query("SELECT id FROM note").all()).toEqual([]);
    });

    test("a statement that fails undoes only itself when the body handles it", async () => {
        await store.transact((notes) => {
            notes.exec("INSERT INTO note VALUES (1)");
            expect(() => notes.exec("INSERT INTO note VALUES (2), (1)")).toThrow("UNIQUE");
            notes.exec("INSERT INTO note VALUES (3)");
            return { commit: true, result: null };
        });
        expect(await stored()).toEqual([1, 3]);
    });

    test("a transaction cannot be moved to another database", async () => {
        const sqlitePath = path.join(directory, "other.db");
        const connecting = await store.transact((notes) => {
            const refused = store.connect({ sqlitePath, templatePath: null }).catch(String);
            notes.exec("INSERT INTO note VALUES (1)");
            return { commit: true, result: { refused } };
        });
        expect(await connecting.refused).toContain("Code inside a transaction called the SQLite store directly");
        expect(fs.existsSync(sqlitePath)).toBe(false);
        expect(store.sqlitePath).toBe(path.join(directory, "kuma.db"));
        expect(await stored()).toEqual([1]);
    });

    test("when SQLite ends the transaction itself, nothing later is stored and the store stays usable", async () => {
        await store.exec(
            "CREATE TRIGGER refuse BEFORE INSERT ON note WHEN new.id = 2 BEGIN SELECT RAISE(ROLLBACK, 'ended'); END"
        );
        const refused = Sqlite.use((sqlite) => sqlite.exec("INSERT INTO note VALUES (2)"));
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    yield* add(1);
                    yield* Effect.ignore(refused);
                    yield* Effect.ignore(Sqlite.use((sqlite) => sqlite.exec("INSERT INTO note VALUES (3)")));
                })
            )
        );
        expect(messageOf(exit)).toContain("ended");
        expect(await stored()).toEqual([]);
        expect(await run(transaction(add(4)))).toEqual(Exit.void);
    });

    describe("when SQLite ends the transaction without an error that reaches the caller", () => {
        const ended = "SQLite has already ended this transaction";
        // The store reads an error with these words as a missing table and returns no rows.
        const conflict = Sqlite.use((sqlite) =>
            sqlite.getAll(Row, "INSERT OR ROLLBACK INTO swallowed VALUES ('a') RETURNING 1 AS id")
        );

        beforeEach(async () => {
            await store.exec('CREATE TABLE swallowed ("no such table" TEXT UNIQUE)');
            await store.exec("INSERT INTO swallowed VALUES ('a')");
        });

        test.each([
            ["the transaction", conflict],
            ["a nested transaction", transaction(conflict)],
        ])("nothing after it in %s is stored", async (_name, end) => {
            const late = Sqlite.use((sqlite) => sqlite.exec("INSERT INTO note VALUES (2)"));
            const exit = await run(transaction(Effect.andThen(add(1), Effect.andThen(end, late))));
            expect(failureOf(exit)).toBe(ended);
            expect(await stored()).toEqual([]);
            expect(await run(transaction(add(3)))).toEqual(Exit.void);
        });

        test("the commit fails", async () => {
            const exit = await run(transaction(Effect.andThen(add(1), conflict)));
            expect(failureOf(exit)).toBe(ended);
            expect(await stored()).toEqual([]);
        });

        test("an error of a nested transaction still reaches the caller", async () => {
            const nested = transaction(Effect.andThen(conflict, Effect.fail("refused")));
            expect(messageOf(await run(transaction(nested)))).toBe("refused");
        });
    });

    test("a full database fails with its own error and the store stays usable", async () => {
        await store.exec("CREATE TABLE filled (value TEXT)");
        await store.getCell(`PRAGMA max_page_count = ${Number(await store.getCell("PRAGMA page_count")) + 3}`);
        const fill = Sqlite.use((sqlite) => sqlite.exec("INSERT INTO filled VALUES (?)", ["x".repeat(3000)]));
        const exit = await run(transaction(Effect.andThen(add(1), Effect.repeat(fill, { times: 100 }))));
        expect(failureOf(exit)).toBe("database or disk is full");
        expect(await stored()).toEqual([]);
        expect(await store.getCell("SELECT COUNT(*) FROM filled")).toBe(0);
        expect(await run(transaction(add(2)))).toEqual(Exit.void);
    });

    test("a commit during which SQLite ends the transaction fails with its own error", async () => {
        faults.endedCommit = true;
        const exit = await run(transaction(add(1)));
        faults.endedCommit = false;
        expect(failureOf(exit)).toBe("forced full disk");
        expect(await stored()).toEqual([]);
        expect(await run(transaction(add(2)))).toEqual(Exit.void);
    });
});

describe("waiting", () => {
    const waiting = "A transaction cannot wait";

    test.each<[string, () => Effect.Effect<unknown, unknown, Sqlite | Notes>]>([
        ["a call to the store that bypasses the transaction", () => Effect.promise(() => store.exec("SELECT 1"))],
        ["a service in a fiber of its own runtime", () => Effect.promise(() => run(add(9)))],
        ["a timer", () => Effect.sleep("10 millis")],
        ["something that never happens", () => Effect.never],
        ["a nested transaction that waits", () => transaction(Effect.never)],
    ])(
        "%s fails at once instead of hanging",
        async (_name, wait) => {
            const exit = await run(transaction(add(1).pipe(Effect.andThen(wait()), Effect.andThen(add(2)))));
            expect(Exit.hasDies(exit)).toBe(true);
            expect(messageOf(exit)).toContain(waiting);
            await Bun.sleep(30);
            expect(await stored()).toEqual([]);
            expect(await run(transaction(add(3)))).toEqual(Exit.void);
        },
        TIME_LIMIT
    );

    test("a store call that bypasses the transaction names the mistake", async () => {
        const messages: Array<string> = [];
        const bypass = () =>
            store.exec("INSERT INTO note VALUES (9)").catch((error: unknown) => messages.push(String(error)));
        await run(
            transaction(
                Effect.andThen(
                    Effect.sync(() => void bypass()),
                    add(1)
                )
            )
        );
        expect(messages).toEqual([expect.stringContaining("called the SQLite store directly")]);
        expect(await stored()).toEqual([1]);
    });

    test("another database is refused before it stores anything", async () => {
        const other = new SQLiteStore();
        await other.connect({
            sqlitePath: path.join(directory, "other.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        const services = Sqlite.layerFromStore(other);
        const write = Sqlite.use((sqlite) => sqlite.exec("CREATE TABLE elsewhere (id)")).pipe(Effect.provide(services));
        const nested = Sqlite.use((sqlite) => sqlite.transaction(write)).pipe(Effect.provide(services));
        for (const call of [write, nested]) {
            const exit = await run(transaction(Effect.andThen(add(1), call)));
            expect(messageOf(exit)).toContain("cannot use another database");
        }
        expect(await stored()).toEqual([]);
        expect(await other.hasTable("elsewhere")).toBe(false);
        await other.close();
    });

    test("a fiber that outlives its transaction gets an error", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const go = yield* Deferred.make<void>();
                const late = Sqlite.use((sqlite) => sqlite.exec("INSERT INTO note VALUES (2)"));
                const fiber = yield* transaction(
                    Effect.andThen(add(1), Effect.forkDetach(Effect.andThen(Deferred.await(go), late)))
                );
                yield* Deferred.succeed(go, undefined);
                return yield* Fiber.join(fiber);
            })
        );
        expect(messageOf(exit)).toContain("Transaction has finished");
        expect(await stored()).toEqual([1]);
    });
});

describe("handles", () => {
    const refused = "Transaction has finished, or another transaction inside it is running";

    test.each([
        ["committed", Effect.void, [1, 2]],
        ["rolled back", Effect.fail("refused"), [1]],
    ])("a fiber that outlives a nested transaction that %s cannot write", async (_name, end, expected) => {
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    const go = yield* Deferred.make<void>();
                    const late = Sqlite.use((sqlite) => sqlite.exec("INSERT INTO note VALUES (3)"));
                    const fork = Effect.forkDetach(Effect.andThen(Deferred.await(go), Effect.exit(late)));
                    const forked = yield* Deferred.make<Fiber.Fiber<Exit.Exit<void, unknown>>>();
                    yield* add(1);
                    const nested = Effect.andThen(fork, (fiber) => Deferred.succeed(forked, fiber));
                    yield* Effect.ignore(transaction(nested.pipe(Effect.andThen(add(2)), Effect.andThen(end))));
                    yield* Deferred.succeed(go, undefined);
                    return messageOf(yield* Fiber.join(yield* Deferred.await(forked)));
                })
            )
        );
        expect(exit).toEqual(Exit.succeed(expect.stringContaining(refused)));
        expect(await stored()).toEqual(expected);
    });

    test.each([
        ["committed", Effect.void, [1, 2]],
        ["rolled back", Effect.fail("refused"), [1]],
    ])("a finalizer that runs after its nested transaction %s cannot write", async (_name, end, expected) => {
        const messages: Array<string> = [];
        const late: Effect.Effect<void, never, Sqlite> = Effect.gen(function* () {
            const exit = yield* Effect.exit(Sqlite.use((sqlite) => sqlite.exec("INSERT INTO note VALUES (3)")));
            messages.push(messageOf(exit));
        });
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    yield* add(1);
                    const nested = Effect.gen(function* () {
                        const inside = yield* Effect.context<Sqlite>();
                        yield* Effect.addFinalizer(() => Effect.provideContext(late, inside));
                        yield* add(2);
                        yield* end;
                    });
                    yield* Effect.ignore(transaction(nested));
                }).pipe(Effect.scoped)
            )
        );
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(messages).toEqual([expect.stringContaining(refused)]);
        expect(await stored()).toEqual(expected);
    });

    test("a nested transaction does not take in the writes of a fiber outside it", async () => {
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    const go = yield* Deferred.make<void>();
                    const outer = yield* Effect.forkChild(Effect.andThen(Deferred.await(go), Effect.exit(add(2))));
                    yield* Effect.yieldNow;
                    const wake = Effect.andThen(Deferred.succeed(go, undefined), Effect.yieldNow);
                    yield* Effect.ignore(transaction(wake.pipe(Effect.andThen(Effect.fail("refused")))));
                    const written = Exit.isSuccess(yield* Fiber.join(outer));
                    const rows = yield* Sqlite.use((sqlite) => sqlite.getAll(Row, "SELECT id FROM note"));
                    return { written, stored: rows.length === 1 };
                })
            )
        );
        if (!Exit.isSuccess(exit)) {
            throw new Error(messageOf(exit));
        }
        expect(exit.value.stored).toBe(exit.value.written);
    });

    test.each([
        "COMMIT",
        "commit;",
        " ; END TRANSACTION",
        "/* now */ ROLLBACK",
        "-- now\nBEGIN",
        "SAVEPOINT mine",
        "RELEASE nested_1",
    ])("%j is refused inside, and nothing is stored", async (sql) => {
        const exit = await run(
            transaction(
                Effect.andThen(
                    add(1),
                    Sqlite.use((sqlite) => sqlite.exec(sql))
                )
            )
        );
        expect(messageOf(exit)).toContain("cannot begin or end one");
        expect(await stored()).toEqual([]);
    });
});

describe("interruption", () => {
    test("interrupted after it started, it still commits all of its writes", async () => {
        const exit = await run(
            Effect.gen(function* () {
                const self = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
                const fiber = yield* Effect.forkChild(
                    Effect.andThen(Deferred.await(self), (caller) =>
                        transaction(
                            Effect.gen(function* () {
                                yield* add(1);
                                caller.interruptUnsafe();
                                yield* add(2);
                            })
                        )
                    )
                );
                yield* Deferred.succeed(self, fiber);
                return yield* Fiber.await(fiber);
            })
        );
        expect(exit).toMatchObject({ _tag: "Success", value: { _tag: "Failure" } });
        expect(await stored()).toEqual([1, 2]);
    });
});

describe("a read transaction", () => {
    test.each([
        ["a statement", read(add(1))],
        ["a transaction inside", read(transaction(add(1)))],
        ["a statement, also inside a transaction", transaction(read(add(1)))],
    ])("refuses %s that writes", async (_name, effect) => {
        expect(messageOf(await run(effect))).toBe("Error: A read transaction cannot write");
        expect(await stored()).toEqual([]);
    });

    test("inside a transaction reads its writes, and does not stop later ones", async () => {
        const exit = await run(
            transaction(
                Effect.gen(function* () {
                    yield* add(1);
                    const rows = yield* read(Sqlite.use((sqlite) => sqlite.getAll(Row, "SELECT id FROM note")));
                    yield* add(2);
                    return rows;
                })
            )
        );
        expect(exit).toEqual(Exit.succeed([{ id: 1 }]));
        expect(await stored()).toEqual([1, 2]);
    });
});
