import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database as BunDatabase } from "bun:sqlite";
import type { SQLQueryBindings } from "bun:sqlite";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLiteModel } from "@/server/sqlite-model";
import type { StoredModel } from "@/server/sqlite-model";
import type Monitor from "@/server/model/monitor";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";

type Faults = { commit?: boolean; endedCommit?: boolean; rollback?: string };
type QueuedValues = {
    getAssoc: Record<string, unknown>;
    find: Array<SQLiteModel>;
    findAll: Array<SQLiteModel>;
    findOne: SQLiteModel;
    [name: string]: unknown;
};

function createFaultingStore(faults: Faults) {
    return new SQLiteStore({
        modelMapping: SQLITE_MODEL_MAPPING,
        databaseFactory(sqlitePath, options) {
            const db = new BunDatabase(sqlitePath, options);
            return {
                query: db.query.bind(db),
                run(sql: string, ...params: Array<Array<SQLQueryBindings>>) {
                    if (sql === "COMMIT" && faults.endedCommit) {
                        db.run("ROLLBACK");
                        throw new Error("forced full disk");
                    }
                    if (sql === "COMMIT" && faults.commit) {
                        throw new Error("forced commit failure");
                    }
                    if (sql === "ROLLBACK" && faults.rollback) {
                        throw new Error(faults.rollback);
                    }
                    return db.run(sql, ...params);
                },
                close: db.close.bind(db),
                get inTransaction() {
                    return db.inTransaction;
                },
            };
        },
    });
}

class FirstNotification extends SQLiteModel {}
class SecondNotification extends SQLiteModel {}

async function fill(transaction: Awaited<ReturnType<SQLiteStore["begin"]>>) {
    let error: unknown;
    for (let row = 0; row < 100 && error === undefined; row++) {
        error = await transaction
            .exec("INSERT INTO full_probe VALUES (?)", ["x".repeat(3000)])
            .catch((failure: unknown) => failure);
    }
    return error;
}

function importInOrder(first: string, second: string, storeModule: string, mappingModule: string) {
    const result = Bun.spawnSync([
        process.execPath,
        "-e",
        `await import(${JSON.stringify(first)}); await import(${JSON.stringify(second)}); const { SQLiteStore } = await import(${JSON.stringify(storeModule)}); const { SQLITE_MODEL_MAPPING } = await import(${JSON.stringify(mappingModule)}); const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING }); if (!(store.createModel("monitor") instanceof SQLITE_MODEL_MAPPING.monitor) || !(store.createModel("heartbeat") instanceof SQLITE_MODEL_MAPPING.heartbeat)) throw new Error("explicit store lost typed models");`,
    ]);
    return { exitCode: result.exitCode, stderr: new TextDecoder().decode(result.stderr) };
}

describe("SQLite store", () => {
    let dir: string;
    let store: SQLiteStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-store-"));
        store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        await store.connect({
            sqlitePath: path.join(dir, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
    });

    afterEach(async () => {
        await store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("keeps the SQLite core bundle outside domain and runtime boundaries", async () => {
        const build = await Bun.build({
            entrypoints: [path.join(process.cwd(), "src/server/sqlite-store.ts")],
            metafile: true,
            target: "bun",
        });
        expect(build.success).toBe(true);

        const inputs = Object.keys(build.metafile!.inputs).map((input) => input.replaceAll("\\", "/"));
        const forbidden = [
            "src/server/model/",
            "src/server/monitor-types/",
            "src/server/notification-providers/",
            "src/server/monitor-runtime-registry.ts",
            "src/server/notification-provider-registry.ts",
            "src/server/socket-handlers/",
            "src/server/bun-http-server.ts",
            "src/server/bun-websocket-server.ts",
        ];
        expect(inputs.filter((input) => forbidden.some((boundary) => input.includes(boundary)))).toEqual([]);
    });

    test("allows store and mapping imports in either order", () => {
        const storeModule = path.join(process.cwd(), "src/server/sqlite-store.ts");
        const mappingModule = path.join(process.cwd(), "src/server/sqlite-model-mapping.ts");

        for (const [first, second] of [
            [storeModule, mappingModule],
            [mappingModule, storeModule],
        ]) {
            const result = importInOrder(first, second, storeModule, mappingModule);
            expect(result.exitCode, result.stderr).toBe(0);
        }
    });

    test("keeps every ordinary database operation outside an active transaction", async () => {
        await store.exec("INSERT INTO notification (name, config) VALUES (?, ?)", ["existing", "{}"]);
        const existing = (await store.findOne("notification", " name = ? ", ["existing"]))!;
        const transaction = await store.begin();
        await transaction.exec("INSERT INTO notification (name, config) VALUES (?, ?)", ["transaction", "{}"]);

        const queuedModel = store.createModel("notification");
        queuedModel.name = "queued-store";
        queuedModel.config = "{}";
        const completed: Array<string> = [];
        const values = {} as QueuedValues;
        const queue = (name: string, operation: () => unknown) =>
            Promise.resolve()
                .then(operation)
                .then((value) => {
                    completed.push(name);
                    values[name] = value;
                });
        const operations = [
            queue("exec", () =>
                store.exec("INSERT INTO notification (name, config) VALUES (?, ?)", ["queued-exec", "{}"])
            ),
            queue("saveModel", () => store.saveModel(queuedModel)),
            queue("deleteModel", () => store.deleteModel(existing)),
            queue("getAll", () => store.getAll("SELECT name FROM notification ORDER BY name")),
            queue("getRow", () => store.getRow("SELECT name FROM notification WHERE name = ?", ["transaction"])),
            queue("getCell", () => store.getCell("SELECT COUNT(*) FROM notification")),
            queue("getCol", () => store.getCol("SELECT name FROM notification ORDER BY name")),
            queue("getAssoc", () => store.getAssoc("SELECT name, id FROM notification ORDER BY name")),
            queue("find", () => store.find("notification", " ORDER BY name ")),
            queue("findAll", () => store.findAll("notification", " ORDER BY name ")),
            queue("findOne", () => store.findOne("notification", " name = ? ", ["transaction"])),
            queue("load", () => store.load("notification", existing.id)),
            queue("count", () => store.count("notification")),
            queue("hasTable", () => store.hasTable("notification")),
        ];

        let finalized = false;
        try {
            await Bun.sleep(20);
            expect(completed).toEqual([]);
            expect(existing.id).not.toBe(0);

            await transaction.commit();
            finalized = true;
            await Promise.all(operations);
        } finally {
            if (!finalized) {
                await transaction.rollback().catch(() => {});
            }
        }

        const names = ["queued-exec", "queued-store", "transaction"];
        expect(completed).toEqual([
            "exec",
            "saveModel",
            "deleteModel",
            "getAll",
            "getRow",
            "getCell",
            "getCol",
            "getAssoc",
            "find",
            "findAll",
            "findOne",
            "load",
            "count",
            "hasTable",
        ]);
        expect(existing.id).toBe(0);
        expect(values.getAll).toEqual(names.map((name) => ({ name })));
        expect(values.getRow).toEqual({ name: "transaction" });
        expect(values.getCell).toBe(3);
        expect(values.getCol).toEqual(names);
        expect(Object.keys(values.getAssoc)).toEqual(names);
        expect(values.find.map(({ name }) => name)).toEqual(names);
        expect(values.findAll.map(({ name }) => name)).toEqual(names);
        expect(values.findOne.name).toBe("transaction");
        expect(values.load).toBeNull();
        expect(values.count).toBe(3);
        expect(values.hasTable).toBe(true);
    });

    test("queues transactions and later ordinary work fairly without nested transactions", async () => {
        await store.exec("CREATE TABLE isolation_order (value TEXT NOT NULL)");
        const first = await store.begin();
        await first.exec("INSERT INTO isolation_order VALUES (?)", ["first"]);

        const completed: Array<string> = [];
        const secondPromise = store.begin().then(
            (transaction) => {
                completed.push("second");
                return { transaction, error: undefined };
            },
            (error: Error) => {
                completed.push(`second-error:${error.message}`);
                return { transaction: undefined, error };
            }
        );
        const ordinary = store.exec("INSERT INTO isolation_order VALUES (?)", ["ordinary"]).then(() => {
            completed.push("ordinary");
        });
        const thirdPromise = store.begin().then(
            (transaction) => {
                completed.push("third");
                return { transaction, error: undefined };
            },
            (error: Error) => {
                completed.push(`third-error:${error.message}`);
                return { transaction: undefined, error };
            }
        );

        let firstFinalized = false;
        try {
            await Bun.sleep(20);
            expect(completed).toEqual([]);
            await first.commit();
            firstFinalized = true;
        } finally {
            if (!firstFinalized) {
                await first.rollback().catch(() => {});
            }
        }

        const { transaction: second, error: secondError } = await secondPromise;
        expect(secondError).toBeUndefined();
        expect(completed).toEqual(["second"]);
        await Bun.sleep(20);
        expect(completed).toEqual(["second"]);
        await second!.exec("INSERT INTO isolation_order VALUES (?)", ["second"]);
        await second!.rollback();

        await ordinary;
        const { transaction: third, error: thirdError } = await thirdPromise;
        expect(thirdError).toBeUndefined();
        expect(completed).toEqual(["second", "ordinary", "third"]);
        await third!.exec("INSERT INTO isolation_order VALUES (?)", ["third"]);
        await third!.commit();
        await expect(third!.commit()).resolves.toBeUndefined();
        await expect(third!.rollback()).resolves.toBeUndefined();

        const fourth = await store.begin();
        await expect(third!.rollback()).resolves.toBeUndefined();
        await expect(third!.exec("INSERT INTO isolation_order VALUES ('stale')")).rejects.toThrow(
            "Transaction has finished"
        );
        await fourth.exec("INSERT INTO isolation_order VALUES (?)", ["fourth"]);
        await fourth.commit();

        expect(await store.getCol("SELECT value FROM isolation_order ORDER BY rowid")).toEqual([
            "first",
            "ordinary",
            "third",
            "fourth",
        ]);
    });

    test("rolls back a failed deferred commit before releasing queued work", async () => {
        await store.exec("CREATE TABLE isolation_parent (id INTEGER PRIMARY KEY)");
        await store.exec(
            "CREATE TABLE isolation_child (parent_id INTEGER REFERENCES isolation_parent(id) DEFERRABLE INITIALLY DEFERRED)"
        );
        await store.exec("CREATE TABLE isolation_log (value TEXT NOT NULL)");

        const transaction = await store.begin();
        await transaction.exec("INSERT INTO isolation_child VALUES (?)", [-1]);
        let ordinaryCompleted = false;
        const ordinary = store.exec("INSERT INTO isolation_log VALUES (?)", ["outside"]).then(() => {
            ordinaryCompleted = true;
        });

        await Bun.sleep(20);
        expect(ordinaryCompleted).toBe(false);
        await expect(transaction.commit()).rejects.toThrow();
        await expect(transaction.rollback()).resolves.toBeUndefined();
        await ordinary;

        expect(await store.getCell("SELECT COUNT(*) FROM isolation_child")).toBe(0);
        expect(await store.getCol("SELECT value FROM isolation_log")).toEqual(["outside"]);
        await expect(transaction.exec("INSERT INTO isolation_log VALUES ('stale')")).rejects.toThrow(
            "Transaction has finished"
        );
        await expect(transaction.saveModel(store.createModel("notification"))).rejects.toThrow(
            "Transaction has finished"
        );
    });

    test("quarantines the connection when a failed commit cannot roll back", async () => {
        await store.close();
        const faults: Faults = {};
        store = createFaultingStore(faults);
        await store.connect({
            sqlitePath: path.join(dir, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        await store.exec("CREATE TABLE poison_probe (value TEXT NOT NULL)");
        faults.commit = true;
        faults.rollback = "forced rollback failure";

        const transaction = await store.begin();
        await transaction.exec("INSERT INTO poison_probe VALUES (?)", ["inside"]);
        const queued = Promise.allSettled([
            store.getCell("SELECT COUNT(*) FROM poison_probe"),
            store.exec("INSERT INTO poison_probe VALUES (?)", ["outside"]),
            store.begin(),
        ]);
        const queuedClose = store.close();
        let queuedResults;

        const error = await transaction.commit().catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors.map(({ message }: Error) => message)).toEqual([
            "forced commit failure",
            "forced rollback failure",
        ]);
        queuedResults = await queued;
        expect(queuedResults.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
        await expect(queuedClose).resolves.toBeUndefined();
        expect(store.isOpen()).toBe(false);
        await expect(store.getCell("SELECT COUNT(*) FROM poison_probe")).rejects.toThrow("quarantined");
        await expect(
            store.connect({
                sqlitePath: path.join(dir, "kuma.db"),
                templatePath: path.join(process.cwd(), "out/kuma.db"),
                testMode: true,
            })
        ).rejects.toThrow("quarantined");

        const observer = new BunDatabase(path.join(dir, "kuma.db"), { readonly: true });
        try {
            expect(
                observer.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM poison_probe").get()?.count
            ).toBe(0);
        } finally {
            observer.close();
        }
        await expect(store.close()).resolves.toBeUndefined();
    });

    test("quarantines the connection when an explicit rollback fails", async () => {
        await store.close();
        const faults: Faults = {};
        store = createFaultingStore(faults);
        await store.connect({
            sqlitePath: path.join(dir, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        await store.exec("CREATE TABLE rollback_poison_probe (value TEXT NOT NULL)");
        faults.rollback = "forced explicit rollback failure";

        const transaction = await store.begin();
        await transaction.exec("INSERT INTO rollback_poison_probe VALUES (?)", ["inside"]);
        const queued = Promise.allSettled([
            store.getCell("SELECT COUNT(*) FROM rollback_poison_probe"),
            store.exec("INSERT INTO rollback_poison_probe VALUES (?)", ["outside"]),
            store.begin(),
        ]);
        const queuedClose = store.close();
        let queuedResults;

        await expect(transaction.rollback()).rejects.toThrow("forced explicit rollback failure");
        queuedResults = await queued;
        expect(queuedResults.map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);
        await expect(queuedClose).resolves.toBeUndefined();
        await expect(store.exec("SELECT 1")).rejects.toThrow("quarantined");

        const observer = new BunDatabase(path.join(dir, "kuma.db"), { readonly: true });
        try {
            expect(
                observer.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM rollback_poison_probe").get()
                    ?.count
            ).toBe(0);
        } finally {
            observer.close();
        }
        await expect(store.close()).resolves.toBeUndefined();
    });

    const setPageLimit = (pages: number) => store.getCell(`PRAGMA max_page_count = ${pages}`);
    const fullProbeRows = () => store.getCol("SELECT value FROM full_probe");

    const ended = "SQLite has already ended this transaction";

    describe("when the database is full", () => {
        beforeEach(async () => {
            await store.exec("CREATE TABLE full_probe (value TEXT NOT NULL)");
            await setPageLimit(Number(await store.getCell("PRAGMA page_count")) + 3);
        });

        test("a rollback after SQLite ended the transaction keeps the store usable", async () => {
            const transaction = await store.begin();
            expect(await fill(transaction)).toMatchObject({ code: "SQLITE_FULL" });
            const queued = store.exec("INSERT INTO full_probe VALUES ('queued')");

            // These would fit, and SQLite would store them at once.
            const late = "INSERT INTO full_probe VALUES ('late')";
            await expect(transaction.exec(late)).rejects.toThrow(ended);
            const model = Object.assign(store.createModel("notification"), { name: "late" });
            await expect(transaction.saveModel(model)).rejects.toThrow(ended);
            await expect(transaction.getAll("SELECT 1")).rejects.toThrow(ended);

            await expect(transaction.rollback()).resolves.toBeUndefined();
            await queued;
            await expect(transaction.exec(late)).rejects.toThrow("Transaction has finished");
            expect(await fullProbeRows()).toEqual(["queued"]);
            expect(await store.count("notification")).toBe(0);
        });

        test("a commit after SQLite ended the transaction fails and keeps the store usable", async () => {
            const transaction = await store.begin();
            await fill(transaction);
            const queued = store.begin();

            await expect(transaction.commit()).rejects.toThrow(ended);
            await expect(transaction.rollback()).resolves.toBeUndefined();

            const next = await queued;
            await next.exec("INSERT INTO full_probe VALUES ('next')");
            await next.commit();
            expect(await fullProbeRows()).toEqual(["next"]);
        });

        test("a larger transaction fits after space is freed", async () => {
            const transaction = await store.begin();
            await fill(transaction);
            await transaction.rollback();
            await setPageLimit(100_000);

            const next = await store.begin();
            expect(await fill(next)).toBeUndefined();
            await next.commit();
            expect(await store.count("full_probe")).toBe(100);
        });
    });

    test("a commit during which SQLite ends the transaction keeps the store usable", async () => {
        await store.close();
        const faults: Faults = { endedCommit: true };
        store = createFaultingStore(faults);
        await store.connect({
            sqlitePath: path.join(dir, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        await store.exec("CREATE TABLE commit_probe (value TEXT)");
        const transaction = await store.begin();
        await transaction.exec("INSERT INTO commit_probe VALUES ('lost')");
        const queued = store.exec("INSERT INTO commit_probe VALUES ('queued')");
        await expect(transaction.commit()).rejects.toThrow("forced full disk");
        await expect(transaction.rollback()).resolves.toBeUndefined();
        await queued;

        faults.endedCommit = false;
        const next = await store.begin();
        await next.exec("INSERT INTO commit_probe VALUES ('next')");
        await next.commit();
        expect(await store.getCol("SELECT value FROM commit_probe")).toEqual(["queued", "next"]);
    });

    test("notices that SQLite ended the transaction when the error does not reach the caller", async () => {
        await store.exec('CREATE TABLE swallowed_probe ("no such table" TEXT UNIQUE)');
        await store.exec("INSERT INTO swallowed_probe VALUES ('a')");
        const transaction = await store.begin();
        const conflict = "INSERT OR ROLLBACK INTO swallowed_probe VALUES ('a') RETURNING *";
        expect(await transaction.getAll(conflict)).toEqual([]);
        const late = "INSERT INTO swallowed_probe VALUES ('late')";
        await expect(transaction.exec(late)).rejects.toThrow(ended);
        await transaction.rollback();
        expect(await store.count("swallowed_probe")).toBe(1);
    });

    test("a failed statement that leaves the transaction open does not end it", async () => {
        await store.exec("CREATE TABLE unique_probe (value TEXT UNIQUE)");
        const transaction = await store.begin();
        await transaction.exec("INSERT INTO unique_probe VALUES ('a')");
        await expect(transaction.exec("INSERT INTO unique_probe VALUES ('a')")).rejects.toThrow("UNIQUE");
        await transaction.exec("INSERT INTO unique_probe VALUES ('b')");
        await transaction.commit();
        expect(await store.getCol("SELECT value FROM unique_probe")).toEqual(["a", "b"]);
    });

    test("rejects 500 waiters and 100 consecutive faulted finalizers without leaking rows", async () => {
        await store.exec("CREATE TABLE poison_stress (value INTEGER NOT NULL)");
        await store.close();

        for (let cycle = 0; cycle < 100; cycle++) {
            const faults: Faults = {};
            store = createFaultingStore(faults);
            await store.connect({
                sqlitePath: path.join(dir, "kuma.db"),
                templatePath: path.join(process.cwd(), "out/kuma.db"),
                testMode: true,
            });
            const transaction = await store.begin();
            await transaction.exec("INSERT INTO poison_stress VALUES (?)", [cycle]);
            const waiterCount = cycle === 0 ? 500 : 3;
            const waiters = Promise.allSettled(
                Array.from({ length: waiterCount }, (_, index) =>
                    index % 3 === 0
                        ? store.getCell("SELECT COUNT(*) FROM poison_stress")
                        : index % 3 === 1
                          ? store.exec("INSERT INTO poison_stress VALUES (?)", [10_000 + index])
                          : store.begin()
                )
            );
            faults.rollback = `forced rollback failure ${cycle}`;
            if (cycle % 2 === 0) {
                faults.commit = true;
                await expect(transaction.commit()).rejects.toBeInstanceOf(AggregateError);
            } else {
                await expect(transaction.rollback()).rejects.toThrow(`forced rollback failure ${cycle}`);
            }
            expect((await waiters).every(({ status }) => status === "rejected")).toBe(true);
            expect(store.isOpen()).toBe(false);
            await expect(store.begin()).rejects.toThrow("quarantined");
            await expect(store.close()).resolves.toBeUndefined();
        }

        const observer = new BunDatabase(path.join(dir, "kuma.db"), { readonly: true });
        try {
            expect(
                observer.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM poison_stress").get()?.count
            ).toBe(0);
        } finally {
            observer.close();
        }
    });

    test("does not expose the raw SQLite connection", () => {
        expect("db" in store).toBe(false);
    });

    test("keeps draining queued work after an operation throws and survives mixed transaction stress", async () => {
        await store.exec("CREATE TABLE isolation_stress (value INTEGER NOT NULL)");
        const blocker = await store.begin();
        const rejected = store.getAll("SELECT FROM isolation_stress");
        const following = store.exec("INSERT INTO isolation_stress VALUES (?)", [-1]);
        await blocker.rollback();
        await expect(rejected).rejects.toThrow();
        await following;

        for (let index = 0; index < 100; index++) {
            const transaction = await store.begin();
            await transaction.exec("INSERT INTO isolation_stress VALUES (?)", [index]);
            const outside = store.exec("INSERT INTO isolation_stress VALUES (?)", [10_000 + index]);
            if (index % 2 === 0) {
                await transaction.commit();
            } else {
                await transaction.rollback();
            }
            await outside;
        }

        expect(await store.count("isolation_stress")).toBe(151);
        expect(await store.getCell("SELECT COUNT(*) FROM isolation_stress WHERE value < 10000")).toBe(51);
        expect(await store.getCell("SELECT COUNT(*) FROM isolation_stress WHERE value >= 10000")).toBe(100);
    });

    test("finishes an already-started ordinary operation before begin and makes close wait", async () => {
        await store.exec("DROP TABLE heartbeat");
        await store.exec("CREATE TABLE heartbeat (id INTEGER PRIMARY KEY AUTOINCREMENT, retries INTEGER)");
        const model = store.createModel("heartbeat");
        model.retries = 1;

        const storing = store.saveModel(model);
        const transaction = await store.begin();
        await transaction.rollback();
        await storing;
        expect(await store.getCell("SELECT retries FROM heartbeat WHERE id = ?", [model.id])).toBe(1);

        const blocker = await store.begin();
        let closed = false;
        const closing = store.close().then(() => {
            closed = true;
        });
        await Bun.sleep(20);
        expect(closed).toBe(false);
        try {
            expect(store.isOpen()).toBe(true);
        } finally {
            await blocker.rollback();
            await closing;
        }
        expect(closed).toBe(true);
        expect(store.isOpen()).toBe(false);
    });

    test("keeps close behind queued work while a transaction is pending", async () => {
        const blocker = await store.begin();
        const queued = store.exec("CREATE TABLE close_pending_transaction (id INTEGER)");
        const closing = store.close();

        await Bun.sleep(20);
        expect(store.isOpen()).toBe(true);
        await blocker.rollback();
        await queued;
        await closing;

        expect(store.isOpen()).toBe(false);
    });

    test("deleteModel deletes stored models, clears their identity, and ignores unsaved models", async () => {
        const notification = store.createModel("notification");
        notification.name = "Trash regression";
        notification.config = "{}";
        const id = await store.saveModel(notification);

        expect(await store.load("notification", id)).not.toBeNull();

        await store.deleteModel(notification);

        expect(notification.id).toBe(0);
        expect(await store.load("notification", id)).toBeNull();
        await expect(store.deleteModel(notification)).resolves.toBeUndefined();

        const unsaved = store.createModel("notification");
        await expect(store.deleteModel(unsaved)).resolves.toBeUndefined();
        await expect(store.deleteModel(Object.assign(new SQLiteModel(), { id }))).rejects.toThrow(
            "Cannot delete model that is not owned by this SQLite store"
        );
    });

    test("serializes freshly created heartbeat models for live socket events", async () => {
        const heartbeat = store.createModel("heartbeat");
        heartbeat.monitor_id = 7;
        heartbeat.status = 1;
        heartbeat.time = "2026-01-01 00:00:00.000";
        heartbeat.msg = "200 - OK";
        heartbeat.ping = 12;
        heartbeat.important = true;
        heartbeat.duration = 50;
        heartbeat.retries = 0;

        expect(heartbeat.toJSON()).toEqual({
            monitorID: 7,
            status: 1,
            time: "2026-01-01 00:00:00.000",
            msg: "200 - OK",
            ping: 12,
            important: true,
            duration: 50,
            retries: 0,
            response: undefined,
        });
    });

    test("uses the explicit immutable model mapping and falls back for unknown tables", () => {
        expect(Object.keys(SQLITE_MODEL_MAPPING).sort()).toEqual([
            "api_key",
            "docker_host",
            "domain_expiry",
            "heartbeat",
            "maintenance",
            "monitor",
            "proxy",
            "remote_browser",
            "tag",
            "user",
        ]);
        expect(store.createModel("monitor")).toBeInstanceOf(SQLITE_MODEL_MAPPING.monitor);
        expect(store.createModel("not_a_model")).toBeInstanceOf(SQLiteModel);
    });

    test("each explicit store creates every supported typed model", () => {
        for (const [table, Model] of Object.entries(SQLITE_MODEL_MAPPING)) {
            expect(store.createModel(table)).toBeInstanceOf(Model);
        }
        expect(store.hydrateModel("heartbeat", { monitor_id: 1 })).toBeInstanceOf(SQLITE_MODEL_MAPPING.heartbeat);
    });

    test("keeps model constructors, models, and persistence isolated per store", async () => {
        const firstDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-mapping-first-"));
        const secondDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-mapping-second-"));
        const firstMapping = { notification: FirstNotification };
        const secondMapping = { notification: SecondNotification };
        const first = new SQLiteStore({ modelMapping: firstMapping });
        const second = new SQLiteStore({ modelMapping: secondMapping });

        try {
            await Promise.all([
                first.connect({
                    sqlitePath: path.join(firstDirectory, "kuma.db"),
                    templatePath: path.join(process.cwd(), "out/kuma.db"),
                    testMode: true,
                }),
                second.connect({
                    sqlitePath: path.join(secondDirectory, "kuma.db"),
                    templatePath: path.join(process.cwd(), "out/kuma.db"),
                    testMode: true,
                }),
            ]);

            firstMapping.notification = SecondNotification;
            const firstModel = first.createModel("notification");
            const secondModel = second.createModel("notification");
            expect(firstModel).toBeInstanceOf(FirstNotification);
            expect(secondModel).toBeInstanceOf(SecondNotification);
            expect(firstModel).not.toBe(secondModel);
            expect(firstModel.constructor).not.toBe(secondModel.constructor);

            firstModel.name = "first-store";
            secondModel.name = "second-store";
            await first.saveModel(firstModel);
            await second.saveModel(secondModel);

            expect(await first.getCell("SELECT name FROM notification")).toBe("first-store");
            expect(await second.getCell("SELECT name FROM notification")).toBe("second-store");
            await expect(second!.saveModel(firstModel)).rejects.toThrow(
                "Cannot save model that is not owned by this SQLite store"
            );
            await expect(second!.deleteModel(firstModel)).rejects.toThrow(
                "Cannot delete model that is not owned by this SQLite store"
            );
            await expect(first.saveModel(secondModel)).rejects.toThrow(
                "Cannot save model that is not owned by this SQLite store"
            );
            await expect(first.deleteModel(secondModel)).rejects.toThrow(
                "Cannot delete model that is not owned by this SQLite store"
            );
            expect(await first.getCell("SELECT name FROM notification")).toBe("first-store");
            expect(await second.getCell("SELECT name FROM notification")).toBe("second-store");
        } finally {
            await first.close();
            await second.close();
            fs.rmSync(firstDirectory, { recursive: true, force: true });
            fs.rmSync(secondDirectory, { recursive: true, force: true });
        }
    });

    test("rejects unknown model properties without changing the SQLite schema", async () => {
        const before = await store.getAll("PRAGMA table_info('notification')");
        const model = store.createModel("notification");
        model.name = "unknown-property";
        model.schemaProbe = "must-not-become-a-column";

        await expect(store.saveModel(model)).rejects.toThrow(
            "Refusing to store unknown column notification.schemaProbe"
        );

        expect(await store.getAll("PRAGMA table_info('notification')")).toEqual(before);
        expect(await store.getCell("SELECT COUNT(*) FROM notification WHERE name = ?", ["unknown-property"])).toBe(0);
    });

    test("does not add a missing known column while saving a model", async () => {
        await store.exec("ALTER TABLE monitor DROP COLUMN ws_subprotocol");
        const before = await store.getAll("PRAGMA table_info('monitor')");
        const model = store.createModel("monitor");
        model.import({ name: "missing-column", wsSubprotocol: "chat" });

        await expect(store.saveModel(model)).rejects.toThrow("ws_subprotocol");

        expect(await store.getAll("PRAGMA table_info('monitor')")).toEqual(before);
        expect(await store.count("monitor", " name = ? ", ["missing-column"])).toBe(0);
    });

    test("saves a row with a column that the application does not know, and keeps its value", async () => {
        await store.exec("ALTER TABLE notification ADD COLUMN customNote TEXT");
        await store.exec("INSERT INTO notification (name, config, customNote) VALUES ('customized', '{}', 'keep')");
        const loaded = (await store.findOne("notification", " name = ? ", ["customized"]))!;
        expect(loaded.customNote).toBe("keep");

        loaded.name = "renamed";
        loaded.customNote = "not ours to change";
        await store.saveModel(loaded);
        expect(await store.getRow("SELECT name, customNote FROM notification")).toEqual({
            name: "renamed",
            customNote: "keep",
        });

        loaded.schemaProbe = "must not be stored";
        loaded.name = "refused";
        await expect(store.saveModel(loaded)).rejects.toThrow(
            "Refusing to store unknown column notification.schemaProbe"
        );
        expect(await store.getCell("SELECT name FROM notification")).toBe("renamed");
    });

    test("saves a row with a generated column", async () => {
        await store.exec("ALTER TABLE notification ADD COLUMN label TEXT AS (upper(name)) VIRTUAL");
        await store.exec("INSERT INTO notification (name, config) VALUES ('first', '{}')");
        const loaded = (await store.findOne("notification"))!;
        expect(loaded.label).toBe("FIRST");

        loaded.name = "second";
        await store.saveModel(loaded);
        expect(await store.getCell("SELECT label FROM notification")).toBe("SECOND");
    });

    test("stores every value in a table that has no description, and refuses an unknown property", async () => {
        await store.exec("CREATE TABLE extra_table (id INTEGER PRIMARY KEY, name TEXT DEFAULT 'default')");
        const model = store.createModel("extra_table");
        model.name = "created";
        await store.saveModel(model);
        expect(await store.getAll("SELECT id, name FROM extra_table")).toEqual([{ id: 1, name: "created" }]);

        model.name = "updated";
        await store.saveModel(model);
        expect(await store.getCell("SELECT name FROM extra_table")).toBe("updated");

        model.name = "refused";
        model.schemaProbe = "no such column";
        await expect(store.saveModel(model)).rejects.toThrow("schemaProbe");
        expect(await store.getCell("SELECT name FROM extra_table")).toBe("updated");
    });

    test("export omits columns whose name starts with two underscores", async () => {
        await store.exec("ALTER TABLE notification ADD COLUMN __internal TEXT");
        await store.exec("ALTER TABLE proxy ADD COLUMN __internal TEXT");
        await store.exec("INSERT INTO notification (name, config, __internal) VALUES ('hook', '{}', 'private')");
        await store.exec(
            "INSERT INTO proxy (user_id, protocol, host, port, auth, __internal) VALUES (1, 'http', '127.0.0.1', 8080, 0, 'private')"
        );

        for (const [table, visible] of [
            ["notification", { name: "hook" }],
            ["proxy", { host: "127.0.0.1" }],
        ] as const) {
            const loaded = (await store.findOne(table))!;
            expect(loaded.__internal).toBe("private");
            expect(loaded.export()).toMatchObject(visible);
            expect(loaded.export()).not.toHaveProperty("__internal");
        }
    });

    test("registered model serializers preserve stored identifiers", () => {
        expect(store.hydrateModel("tag", { id: 7, name: "monitor_name", color: "#D97706" }).toJSON()).toEqual({
            id: 7,
            name: "monitor_name",
            color: "#D97706",
        });
        expect(
            store
                .hydrateModel("proxy", {
                    id: 8,
                    user_id: 3,
                    protocol: "http",
                    host: "127.0.0.1",
                    port: 8080,
                    auth: 0,
                    active: 1,
                    default: 0,
                    created_date: "2026-01-01 00:00:00",
                })
                .toJSON()
        ).toMatchObject({ id: 8, userId: 3, protocol: "http", host: "127.0.0.1", port: 8080 });
    });

    test("stores monitor camelCase fields in canonical snake_case columns", async () => {
        await store.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, ?, ?)", [
            1,
            "smoke",
            "hash",
            1,
        ]);

        const model = store.createModel("monitor");
        model.import({
            active: true,
            accepted_statuscodes_json: '["200-299"]',
            domainExpiryNotification: false,
            expiryNotification: false,
            ignoreTls: false,
            interval: 60,
            invertKeyword: false,
            ipFamily: "ipv4",
            maxretries: 0,
            name: "Store mapping",
            proxyId: null,
            pushToken: "push-token",
            responseMaxLength: 1024,
            retryInterval: 20,
            saveErrorResponse: true,
            saveResponse: false,
            type: "http",
            upsideDown: false,
            url: "http://127.0.0.1",
            user_id: 1,
            weight: 2000,
            wsSubprotocol: "chat",
        });

        const id = await store.saveModel(model);
        const columns = await store.getCol("SELECT name FROM pragma_table_info('monitor')");

        expect(columns.includes("ignoreTls")).toBe(false);
        expect(columns.includes("expiryNotification")).toBe(false);
        expect(columns.includes("domainExpiryNotification")).toBe(false);
        expect(columns.includes("proxyId")).toBe(false);
        expect(columns.includes("pushToken")).toBe(false);
        expect(columns.includes("responseMaxLength")).toBe(false);
        expect(columns.includes("retryInterval")).toBe(false);
        expect(columns.includes("saveResponse")).toBe(false);
        expect(columns.includes("wsSubprotocol")).toBe(false);
        expect(columns.includes("ipFamily")).toBe(false);

        const row = (await store.getRow(
            "SELECT ignore_tls, expiry_notification, domain_expiry_notification, retry_interval, save_response, save_error_response, response_max_length, push_token, ws_subprotocol, ip_family FROM monitor WHERE id = ?",
            [id]
        ))!;
        expect(Number(row.ignore_tls)).toBe(0);
        expect(Number(row.expiry_notification)).toBe(0);
        expect(Number(row.domain_expiry_notification)).toBe(0);
        expect(Number(row.retry_interval)).toBe(20);
        expect(Number(row.save_response)).toBe(0);
        expect(Number(row.save_error_response)).toBe(1);
        expect(Number(row.response_max_length)).toBe(1024);
        expect(row.push_token).toBe("push-token");
        expect(row.ws_subprotocol).toBe("chat");
        expect(row.ip_family).toBe("ipv4");

        const loaded = (await store.load("monitor", id)) as StoredModel<Monitor>;
        expect(loaded.getIgnoreTls()).toBe(false);
        expect(loaded.isEnabledExpiryNotification()).toBe(false);
        expect(loaded.domainExpiryNotification).toBe(false);
        expect(loaded.retryInterval).toBe(20);
        expect(loaded.responseMaxLength).toBe(1024);
        expect(loaded.pushToken).toBe("push-token");
        expect(loaded.wsSubprotocol).toBe("chat");
        expect(loaded.ipFamily).toBe("ipv4");
    });

    test("prefers canonical monitor columns over legacy stray camelCase columns", async () => {
        await store.exec('ALTER TABLE monitor ADD COLUMN "ignoreTls" TEXT');
        await store.exec(
            'INSERT INTO monitor (name, type, url, interval, retry_interval, ignore_tls, "ignoreTls", accepted_statuscodes_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            ["Legacy mapping", "http", "http://127.0.0.1", 60, 20, 0, "1", '["200-299"]']
        );

        const loaded = (await store.findOne("monitor", " name = ? ", ["Legacy mapping"])) as StoredModel<Monitor>;

        expect(loaded.ignore_tls).toBe(false);
        expect(loaded.ignoreTls).toBe(false);
        expect(loaded.getIgnoreTls()).toBe(false);
    });

    test("a write through either name of a monitor column is stored", async () => {
        const created = store.createModel("monitor");
        created.import({
            name: "Two names",
            bearer_token: "old",
            pushToken: "old",
            dns_resolve_type: "A",
            game: "old",
        });
        const id = await store.saveModel(created);

        const loaded = (await store.load("monitor", id)) as StoredModel<Monitor>;
        loaded.bearer_token = "";
        loaded.pushToken = null;
        loaded.dns_resolve_type = undefined;
        loaded.oauth_scopes = "read";
        loaded.oauthAudience = "audience";
        expect([loaded.bearerToken, loaded.push_token]).toEqual(["", null]);
        await store.saveModel(loaded);

        expect(
            await store.getRow(
                "SELECT bearer_token, push_token, dns_resolve_type, oauth_scopes, oauth_audience, game FROM monitor WHERE id = ?",
                [id]
            )
        ).toEqual({
            bearer_token: "",
            push_token: null,
            dns_resolve_type: "A",
            oauth_scopes: "read",
            oauth_audience: "audience",
            game: "old",
        });
    });

    test("monitor CRUD round-trip preserves socket API field names", async () => {
        await store.exec("INSERT INTO user (id, username, password, active) VALUES (?, ?, ?, ?)", [
            1,
            "smoke",
            "hash",
            1,
        ]);

        const createPayload = {
            active: true,
            accepted_statuscodes_json: '["200-299"]',
            domainExpiryNotification: true,
            expiryNotification: false,
            ignoreTls: true,
            interval: 45,
            invertKeyword: true,
            ipFamily: "dual-stack",
            maxretries: 2,
            name: "Round-trip monitor",
            proxyId: null,
            pushToken: "round-trip-token",
            responseMaxLength: 2048,
            retryInterval: 15,
            retryOnlyOnStatusCodeFailure: true,
            saveErrorResponse: false,
            saveResponse: true,
            type: "http",
            upsideDown: true,
            url: "http://127.0.0.1:8080",
            user_id: 1,
            weight: 1500,
            wsSubprotocol: "graphql-ws",
        };

        const model = store.createModel("monitor");
        model.import(createPayload);
        const id = await store.saveModel(model);

        const created = (await store.load("monitor", id)) as StoredModel<Monitor>;
        expect(created.getIgnoreTls()).toBe(true);
        expect(created.isInvertKeyword()).toBe(true);
        expect(created.domainExpiryNotification).toBe(true);
        expect(created.isEnabledExpiryNotification()).toBe(false);
        expect(created.retryInterval).toBe(15);
        expect(created.retry_only_on_status_code_failure).toBe(true);
        expect(created.responseMaxLength).toBe(2048);
        expect(created.getSaveResponse()).toBe(true);
        expect(created.getSaveErrorResponse()).toBe(false);
        expect(created.pushToken).toBe("round-trip-token");
        expect(created.wsSubprotocol).toBe("graphql-ws");
        expect(created.ipFamily).toBe("dual-stack");
        expect(created.isUpsideDown()).toBe(true);

        created.import({
            name: "Updated round-trip monitor",
            ignoreTls: false,
            pushToken: "updated-token",
            wsSubprotocol: "json",
        });
        await store.saveModel(created);

        const updated = (await store.load("monitor", id)) as StoredModel<Monitor>;
        expect(updated.name).toBe("Updated round-trip monitor");
        expect(updated.getIgnoreTls()).toBe(false);
        expect(updated.pushToken).toBe("updated-token");
        expect(updated.retryInterval).toBe(15);
        expect(updated.wsSubprotocol).toBe("json");
        expect(updated.retry_only_on_status_code_failure).toBe(true);
        expect(updated.responseMaxLength).toBe(2048);
    });
});
