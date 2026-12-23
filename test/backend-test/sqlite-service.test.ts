import { expect, test } from "bun:test";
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
