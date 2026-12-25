import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { heartbeatLayer } from "@/../test/heartbeats";
import { makeRepositories } from "@/../test/repositories";
import { UP } from "@/constants";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { MonitorRepository } from "@/server/repositories/monitors";
import { Heartbeats } from "@/server/services/heartbeats";
import { Sqlite } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const REFUSED = "Another program is using the database. Try again.";

let directory: string;
let file: string;
let store: SQLiteStore;
let repositories: ReturnType<typeof makeRepositories>;
/** Called right before the store starts a transaction. */
let beforeBegin: () => void;
/** Stands for another program that has the database open. It never waits for a lock. */
let other: Database;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-write-lock-"));
    file = path.join(directory, "kuma.db");
    beforeBegin = () => {};
    store = new SQLiteStore({
        modelMapping: SQLITE_MODEL_MAPPING,
        databaseFactory(sqlitePath, options) {
            const db = new Database(sqlitePath, options);
            return {
                query: db.query.bind(db),
                run(sql: string) {
                    if (sql.startsWith("BEGIN")) {
                        beforeBegin();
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
    await store.connect({ sqlitePath: file, templatePath: path.join(process.cwd(), "out/kuma.db") });
    await store.exec("INSERT INTO user (id, username, password) VALUES (1, 'owner', 'hash')");
    await store.exec(
        "INSERT INTO monitor (id, name, type, user_id) VALUES (1, 'child', 'manual', 1), (2, 'group', 'group', 1)"
    );
    repositories = makeRepositories(store);
    other = new Database(file);
    other.run("PRAGMA busy_timeout = 0");
});

afterEach(async () => {
    other.close();
    await repositories.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const child = { id: 1, name: "child", type: "manual", parent: null };
const moveIntoGroup = () =>
    repositories.runPromise(
        MonitorRepository.use((monitors) =>
            monitors.edit(
                { id: 1, monitor: { ...child, parent: 2 }, previous: child, sentColumns: ["parent"] },
                { parent: 2 },
                1
            )
        )
    );

const rename = () => other.run("UPDATE monitor SET name = 'renamed' WHERE id = 2");
const parent = () => store.getCell("SELECT parent FROM monitor WHERE id = 1");

test("saving a monitor waits while another process holds the write lock", async () => {
    const waiting = path.join(directory, "waiting");
    const script = `
        import { Database } from "bun:sqlite";
        import fs from "node:fs";
        const db = new Database(process.argv[1]);
        db.run("BEGIN IMMEDIATE");
        console.log("locked");
        while (!fs.existsSync(process.argv[2])) {
            Bun.sleepSync(5);
        }
        Bun.sleepSync(300);
        db.run("ROLLBACK");
        db.close();`;
    const holder = Bun.spawn([process.execPath, "-e", script, file, waiting], { stdout: "pipe", stderr: "inherit" });
    await holder.stdout.getReader().read();
    beforeBegin = () => fs.writeFileSync(waiting, "");

    await moveIntoGroup();

    expect(await parent()).toBe(2);
    expect(await holder.exited).toBe(0);
});

test("nothing can write between the read and the write of a transaction", async () => {
    const transaction = await store.begin();
    try {
        await transaction.getCell("SELECT 1 FROM monitor WHERE id = 2");
        expect(rename).toThrow("database is locked");
        await transaction.exec("UPDATE monitor SET parent = 2 WHERE id = 1");
        await transaction.commit();
    } finally {
        await transaction.rollback();
    }

    await store.transact((synchronous) => {
        synchronous.getAll("SELECT 1 FROM monitor WHERE id = 2");
        expect(rename).toThrow("database is locked");
        synchronous.exec("UPDATE monitor SET interval = 90 WHERE id = 1");
        return { commit: true, result: null };
    });

    expect(await store.getRow("SELECT parent, interval FROM monitor WHERE id = 1")).toEqual({
        parent: 2,
        interval: 90,
    });
    rename();
});

test("a transaction that is refused changes nothing and does not hold up later work", async () => {
    await store.exec("PRAGMA busy_timeout = 20");
    other.run("BEGIN IMMEDIATE");
    let bodyRan = false;

    const results = await Promise.allSettled([
        moveIntoGroup(),
        store.begin().then((transaction) => transaction.rollback()),
        store.transact(() => {
            bodyRan = true;
            return { commit: true, result: null };
        }),
        store.count("monitor"),
    ]);

    expect(results).toEqual([
        { status: "rejected", reason: expect.objectContaining({ message: REFUSED }) },
        { status: "rejected", reason: expect.objectContaining({ message: REFUSED }) },
        { status: "rejected", reason: expect.objectContaining({ message: REFUSED }) },
        { status: "fulfilled", value: 2 },
    ]);
    expect(bodyRan).toBe(false);
    expect(await parent()).toBeNull();

    other.run("ROLLBACK");
    await moveIntoGroup();
    expect(await parent()).toBe(2);
    // The lock is free again, so the store left no transaction open.
    other.run("BEGIN IMMEDIATE");
    other.run("ROLLBACK");
});

test("reading the uptime and the chart does not wait for a write of another program", async () => {
    await store.exec("PRAGMA busy_timeout = 20");
    const heartbeats = ManagedRuntime.make(heartbeatLayer(store));
    const record = Heartbeats.use((beats) =>
        beats.exclusively(1, ({ record: add }) =>
            add({ status: UP, time: "2030-01-01 12:00:00.000", important: false })
        )
    );
    await heartbeats.runPromise(record);
    await heartbeats.runPromise(Heartbeats.use(({ reset }) => reset));

    other.run("BEGIN IMMEDIATE");
    other.run("UPDATE stat_daily SET up = 3, down = 1");
    const read = Heartbeats.use((beats) => beats.chart(1, "day", 1));
    expect(await heartbeats.runPromise(read)).toEqual([expect.objectContaining({ up: 1, down: 0 })]);
    expect(await heartbeats.runPromise(Heartbeats.use((beats) => beats.stats(1)))).toMatchObject({
        year: { uptime: 1 },
    });
    const refusal = Effect.flip(Heartbeats.use((beats) => beats.clearMonitor(2, 1)));
    expect(await heartbeats.runPromise(refusal)).toMatchObject({ _tag: "HeartbeatsNotOwned" });
    other.run("ROLLBACK");

    // The read has ended its transaction, so a beat can be stored.
    await heartbeats.runPromise(record);
    expect(await store.getCell("SELECT up FROM stat_daily")).toBe(2);
    await heartbeats.dispose();
});

test("asking for the owner of a monitor does not wait for a write of another program", async () => {
    await store.exec("PRAGMA busy_timeout = 20");
    other.run("BEGIN IMMEDIATE");
    const owners = Effect.all(
        [1, 2].map((userID) => MaintenanceRepository.use((maintenances) => maintenances.ownsMonitor(1, userID)))
    );
    expect(await repositories.runPromise(owners)).toEqual([true, false]);
    other.run("ROLLBACK");
});

test("a read transaction sees one state of the database", async () => {
    const readTwice = Sqlite.use((sqlite) => {
        const name = sqlite.getAll(Schema.Struct({ name: Schema.String }), "SELECT name FROM monitor WHERE id = 2");
        return sqlite.readTransaction(
            Effect.zip(
                Effect.tap(name, () => Effect.sync(rename)),
                name
            )
        );
    });
    expect(await repositories.runPromise(readTwice)).toEqual([[{ name: "group" }], [{ name: "group" }]]);
    expect(await store.getCell("SELECT name FROM monitor WHERE id = 2")).toBe("renamed");
});
