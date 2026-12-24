import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { Sqlite } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const testStore = Effect.acquireRelease(
    Effect.promise(async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-sqlite-service-"));
        const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        await store.connect({
            sqlitePath: path.join(directory, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        // SQLite stores the text, although the column is declared as a number.
        await store.exec("CREATE TABLE probe (id INTEGER PRIMARY KEY, seconds INTEGER)");
        await store.exec("INSERT INTO probe VALUES (1, 60), (2, 'oops'), (3, 30)");
        return { directory, store };
    }),
    ({ directory, store }) =>
        Effect.promise(async () => {
            await store.close();
            fs.rmSync(directory, { recursive: true, force: true });
        })
);

const Probe = Schema.Struct({ id: Schema.Int, seconds: Schema.Int });

test("a row that contradicts a guaranteed schema is a defect", async () => {
    const exit = await Effect.gen(function* () {
        const { store } = yield* testStore;
        const read = Sqlite.use((sqlite) => sqlite.getAll(Probe, "SELECT id, seconds FROM probe"));
        return yield* Effect.exit(Effect.provide(read, Sqlite.layerFromStore(store)));
    }).pipe(Effect.scoped, Effect.runPromise);

    expect(Exit.hasDies(exit)).toBe(true);
});

const attempt = <A, I>(row: Schema.Codec<A, I>, sql: string) =>
    Effect.gen(function* () {
        const { store } = yield* testStore;
        const services = Sqlite.layerFromStore(store);
        const exit = yield* Effect.exit(
            Effect.provide(
                Sqlite.use(({ query }) => query(row, sql)),
                services
            )
        );
        return { exit, stored: yield* Effect.promise(() => store.getAll("SELECT id, seconds FROM probe")) };
    }).pipe(Effect.scoped, Effect.runPromise);

describe("a query", () => {
    const stored = [
        { id: 1, seconds: 60 },
        { id: 2, seconds: "oops" },
        { id: 3, seconds: 30 },
    ];

    test("returns the rows of a write and stores it", async () => {
        const outcome = await attempt(Probe, "UPDATE probe SET seconds = 5 WHERE id = 1 RETURNING id, seconds");
        expect(outcome.exit).toEqual(Exit.succeed([{ id: 1, seconds: 5 }]));
        expect(outcome.stored[0]).toEqual({ id: 1, seconds: 5 });
    });

    test("fails if the table does not exist, where getAll finds nothing", async () => {
        const outcome = await attempt(Probe, "DELETE FROM absent WHERE id = 1 RETURNING id, seconds");
        expect(Exit.hasFails(outcome.exit)).toBe(true);
        expect(String(outcome.exit)).toContain("no such table: absent");
    });

    test("undoes a write whose rows do not match the schema", async () => {
        const outcome = await attempt(Probe, "UPDATE probe SET id = id + 10 RETURNING id, seconds");
        expect(Exit.hasDies(outcome.exit)).toBe(true);
        expect(outcome.stored).toEqual(stored);
    });

    test("undoes only itself if the caller of the transaction goes on", async () => {
        const rows = await Effect.gen(function* () {
            const { store } = yield* testStore;
            yield* Sqlite.use(({ exec, query, transaction }) =>
                transaction(
                    Effect.gen(function* () {
                        yield* exec("UPDATE probe SET seconds = 7 WHERE id = 1");
                        yield* Effect.exit(query(Probe, "UPDATE probe SET seconds = 'bad' RETURNING id, seconds"));
                    })
                )
            ).pipe(Effect.provide(Sqlite.layerFromStore(store)));
            return yield* Effect.promise(() => store.getAll("SELECT id, seconds FROM probe"));
        }).pipe(Effect.scoped, Effect.runPromise);
        expect(rows).toEqual([{ id: 1, seconds: 7 }, ...stored.slice(1)]);
    });
});

test("rows decoded one by one leave out only the wrong one", async () => {
    const outcome = await Effect.gen(function* () {
        const { store } = yield* testStore;
        const rows = yield* Sqlite.use((sqlite) =>
            sqlite.getAll(Schema.Record(Schema.String, Schema.Unknown), "SELECT id, seconds FROM probe ORDER BY id")
        ).pipe(Effect.provide(Sqlite.layerFromStore(store)));
        const [probes, errors] = yield* Effect.partition(rows, (row) => Schema.decodeUnknownEffect(Probe)(row));
        return { messages: errors.map((error) => error.message), probes };
    }).pipe(Effect.scoped, Effect.runPromise);

    expect(outcome.probes.map(({ id }) => id)).toEqual([1, 3]);
    expect(outcome.messages).toHaveLength(1);
    expect(outcome.messages[0]).toContain("seconds");
    expect(outcome.messages[0]).not.toContain("oops");
});

test("a service called inside a store transaction waits for that transaction to end", async () => {
    const outcome = await Effect.gen(function* () {
        const { store } = yield* testStore;
        const transaction = yield* Effect.promise(() => store.begin());
        let finished = false;
        const call = Sqlite.use((sqlite) => sqlite.exec("UPDATE probe SET seconds = 1")).pipe(
            Effect.provide(Sqlite.layerFromStore(store)),
            Effect.runPromise
        );
        void call.then(() => (finished = true));

        yield* Effect.promise(() => Bun.sleep(50));
        const finishedInside = finished;
        yield* Effect.promise(() => transaction.commit());
        yield* Effect.promise(() => call);
        return { finishedInside, finishedAfter: finished };
    }).pipe(Effect.scoped, Effect.runPromise);

    expect(outcome).toEqual({ finishedInside: false, finishedAfter: true });
});
