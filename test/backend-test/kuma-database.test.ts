import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { defaultAppConfig } from "@/../test/app-config";
import { DatabaseMaintenance, DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { makeDatabaseConnection } from "@/server/services/database-connection";
import { DatabaseTemplate } from "@/server/services/database-template";
import { KumaDatabase } from "@/server/services/kuma-database";
import { Sqlite } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";
import { connectAndUpgrade, startingSchemas, storedVersion } from "./starting-schemas";

const TIME_LIMIT = 20_000;
const template = path.join(import.meta.dirname, "../../out/kuma.db");

let directory: string;
let file: string;

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-kuma-database-"));
    file = path.join(directory, "kuma.db");
});

afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

const createStore = () => new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });

function makeRuntime(store = createStore(), prepare: Effect.Effect<string> = Effect.succeed(template)) {
    const runtime = ManagedRuntime.make(
        KumaDatabase.layerFromStore(store).pipe(
            Layer.provideMerge(DatabaseMaintenance.layer),
            Layer.provide(Layer.succeed(DatabaseTemplate, { prepare })),
            Layer.provide(DataDirectory.layer),
            Layer.provide(Layer.succeed(AppConfig, { ...defaultAppConfig, dataDir: directory }))
        )
    );
    return { runtime, store, gate: new DatabaseMaintenanceCoordinator(runtime) };
}

const notes = () => {
    using db = new Database(file);
    return db.query("SELECT value FROM setting WHERE key = 'note'").values();
};
const addNote = "INSERT INTO setting (key, value) VALUES ('note', ?)";

test("a service can query the database while it is built", async () => {
    const { runtime, store } = makeRuntime();
    const Count = Schema.Struct({ count: Schema.Int });
    let counted: unknown;
    const reader = Layer.effectDiscard(
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            counted = yield* sqlite.getAll(Count, "SELECT COUNT(*) AS count FROM monitor");
        })
    );

    await runtime.runPromise(Effect.scoped(Layer.build(reader)));

    expect(counted).toEqual([{ count: 0 }]);
    expect(store.isOpen()).toBe(true);
    await runtime.dispose();
    expect(store.isOpen()).toBe(false);
    expect(fs.readdirSync(directory)).toEqual(["kuma.db"]);
});

test("an existing database needs no template, and an old db-config.json goes away", async () => {
    fs.copyFileSync(template, file);
    fs.writeFileSync(path.join(directory, "db-config.json"), '{"type":"sqlite"}');
    const { runtime } = makeRuntime(createStore(), Effect.die(new Error("The template is not needed")));

    await runtime.context();
    await runtime.dispose();

    expect(fs.readdirSync(directory)).toEqual(["kuma.db"]);
});

test("it does not open when db-config.json cannot be removed", async () => {
    fs.mkdirSync(path.join(directory, "db-config.json"));
    const { runtime, store } = makeRuntime();

    const error = await runtime.runPromise(Effect.void).catch(String);
    expect(error).toContain("Failed to prepare your database: ");
    await runtime.dispose();

    expect(store.isOpen()).toBe(false);
    expect(fs.readdirSync(directory)).toEqual(["db-config.json"]);
});

test("a source run says that the template could not be generated", async () => {
    const { execPath } = process;
    process.execPath = path.join(directory, "missing-bun");
    try {
        const prepared = Effect.gen(function* () {
            const { prepare } = yield* DatabaseTemplate;
            return yield* prepare;
        }).pipe(Effect.provide(DatabaseTemplate.layer));
        const error = await Effect.runPromise(Effect.flip(prepared));
        expect(error.message).toStartWith("Failed to generate the database template: ");
    } finally {
        process.execPath = execPath;
    }
});

test.each(["run", "maintain"] as const)(
    "it stays open until work that %p has started is stored",
    async (method) => {
        const { runtime, store, gate } = makeRuntime();
        await runtime.context();
        const started = Promise.withResolvers<void>();
        const end = Promise.withResolvers<void>();
        const work = Promise.allSettled([
            gate[method](async () => {
                started.resolve();
                await end.promise;
                await store.exec(addNote, ["last"]);
            }),
        ]);
        await started.promise;

        const disposal = runtime.dispose();
        await Bun.sleep(20);
        expect(store.isOpen()).toBe(true);
        end.resolve();
        await disposal;
        await work;

        expect(store.isOpen()).toBe(false);
        expect(fs.readdirSync(directory)).toEqual(["kuma.db"]);
        expect(notes()).toEqual([["last"]]);
    },
    TIME_LIMIT
);

test("a failure to close is not silent, and the connection is closed all the same", async () => {
    const { runtime, store } = makeRuntime();
    await runtime.context();
    await store.exec(addNote, ["kept"]);
    store.exec = () => Promise.reject(new Error("disk I/O error"));

    expect(await runtime.dispose().then(() => "closed", String)).toContain("disk I/O error");

    expect(store.isOpen()).toBe(false);
    expect(notes()).toEqual([["kept"]]);
});

test("closing for a snapshot leaves the connection open if the WAL cannot be written", async () => {
    const { runtime, store } = makeRuntime();
    await runtime.context();
    const { exec } = store;
    store.exec = () => Promise.reject(new Error("disk I/O error"));

    const closing = runtime.runPromise(KumaDatabase.use(({ close }) => close));
    expect(await closing.then(() => "closed", String)).toContain("disk I/O error");

    expect(store.isOpen()).toBe(true);
    store.exec = exec;
    await runtime.dispose();
});

test("a failure to open is not lost when the runtime is disposed while the connection closes", async () => {
    const store = createStore();
    store.connect = async () => {
        throw new Error("refused");
    };
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    store.close = () => {
        closing.resolve();
        return closed.promise;
    };
    const { runtime } = makeRuntime(store);

    const opened = runtime.context().then(() => "opened", String);
    await closing.promise;
    const disposed = runtime.dispose();
    closed.resolve();

    expect(await opened).toContain("Failed to prepare your database: refused");
    await disposed;
});

test(
    "a failed upgrade keeps the data, closes the connection, and the next start finishes it",
    async () => {
        {
            using db = new Database(file, { create: true });
            startingSchemas["Uptime Kuma 2.4.0"].create(db);
            db.run(addNote, ["before"]);
            db.run(
                "CREATE TRIGGER refuse BEFORE INSERT ON setting WHEN NEW.key = 'buna_schema_version' BEGIN SELECT RAISE(ABORT, 'refused'); END"
            );
        }
        const first = makeRuntime();

        expect(await first.runtime.context().then(() => "opened", String)).toContain(
            "Failed to prepare your database: refused"
        );
        expect(first.store.isOpen()).toBe(false);
        await first.runtime.dispose();
        expect(notes()).toEqual([["before"]]);

        {
            using db = new Database(file);
            expect(db.query("SELECT value FROM setting WHERE key = 'buna_schema_version'").get()).toBeNull();
            db.run("DROP TRIGGER refuse");
        }
        const second = makeRuntime();
        await second.runtime.context();
        const upgraded = createStore();
        await second.runtime.dispose();
        await connectAndUpgrade(upgraded, file);
        expect(await storedVersion(upgraded)).toBe(4);
        await upgraded.close();
        expect(notes()).toEqual([["before"]]);
    },
    TIME_LIMIT
);

test("disposal does not wait for a database that is still being opened", async () => {
    const preparing = Promise.withResolvers<void>();
    const { runtime, store } = makeRuntime(
        createStore(),
        Effect.andThen(
            Effect.sync(() => preparing.resolve()),
            Effect.never
        )
    );
    const opening = Promise.allSettled([runtime.context()]);
    await preparing.promise;

    await runtime.dispose();

    expect((await opening)[0].status).toBe("rejected");
    expect(store.isOpen()).toBe(false);
    expect(fs.readdirSync(directory)).toEqual([]);
});

test("a connection that could not be opened is closed again", async () => {
    const store = createStore();
    const { open } = makeDatabaseConnection({
        store,
        sqlitePath: file,
        template: Effect.succeed(template),
        upgrade: Sqlite.use((sqlite) => sqlite.exec("INSERT INTO missing VALUES (1)")),
        testMode: false,
    });

    expect(await Effect.runPromise(open).then(() => "opened", String)).toContain("no such table: missing");

    expect(store.isOpen()).toBe(false);
});

test("two databases with their own files and upgrades do not affect each other", async () => {
    const connect = (name: string) => {
        const store = createStore();
        const connection = makeDatabaseConnection({
            store,
            sqlitePath: path.join(directory, name),
            template: Effect.succeed(template),
            upgrade: Sqlite.use((sqlite) => sqlite.exec(addNote, [name])),
            testMode: false,
        });
        return { store, ...connection };
    };
    const [first, second] = [connect("first.db"), connect("second.db")];

    await Effect.runPromise(Effect.andThen(first.open, second.open));
    await Effect.runPromise(first.close);

    expect(first.store.isOpen()).toBe(false);
    expect(await second.store.getAll("SELECT value FROM setting WHERE key = 'note'")).toEqual([{ value: "second.db" }]);
    expect(await Effect.runPromise(second.size)).toBeGreaterThan(0);
    await Effect.runPromise(Effect.andThen(second.shrink, second.close));
    expect(fs.readdirSync(directory).sort()).toEqual(["first.db", "second.db"]);
});
