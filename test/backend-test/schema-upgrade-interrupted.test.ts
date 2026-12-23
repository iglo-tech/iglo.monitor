import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database as BunDatabase } from "bun:sqlite";
import { applySqlFile } from "@/db/schema/sql-utils";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";
import { hasColumn, hasTable, setSchemaVersion, startingSchemas } from "./starting-schemas";

setDefaultTimeout(60_000);

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8");

/** One row for every rule of the upgrades: renamed games, LINE Notify, domains without expiry data, repeats. */
function fill(db: BunDatabase) {
    db.run("INSERT INTO user (id, username, password) VALUES (1, 'synthetic', 'unused')");
    db.run(`INSERT INTO monitor (id, name, type, user_id, interval, url, hostname, game) VALUES
        (1, 'Web', 'http', 1, 90, 'https://example.com', NULL, NULL),
        (2, 'Game', 'gamedig', 1, 60, NULL, 'games.example.invalid', 'tf2'),
        (3, 'Local', 'http', 1, 60, 'https://service.local', NULL, NULL)`);
    db.run(`INSERT INTO notification (id, user_id, name, active, config) VALUES
        (1, 1, 'Hook', 1, '{"type":"webhook"}'), (2, 1, 'Old', 1, '{"type":"line-notify"}')`);
    db.run("INSERT INTO monitor_notification (id, monitor_id, notification_id) VALUES (1, 1, 1), (2, 2, 2)");
    db.run(`INSERT INTO heartbeat (id, monitor_id, status, msg, time, important) VALUES
        (1, 1, 1, 'up', '2025-10-21 12:00:00.000', 1), (2, 1, 0, 'down', '2025-10-21 12:01:00.000', 1)`);
    db.run(`INSERT INTO setting ("key", value) VALUES ('entryPage', '"statusPage-example"')`);
    if (hasColumn(db, "monitor", "resend_interval")) {
        db.run("UPDATE monitor SET resend_interval = 3");
    }
    db.run("UPDATE monitor SET json_path_operator = NULL");
    if (hasColumn(db, "monitor", "domain_expiry_notification")) {
        db.run("UPDATE monitor SET domain_expiry_notification = 1");
    }
    if (hasTable(db, "status_page")) {
        db.run("INSERT INTO status_page (id, slug, title, icon, theme) VALUES (1, 'example', 'Example', '', 'light')");
    }
}

const databases: Array<[name: string, create: (db: BunDatabase) => void]> = [
    ["the filled Uptime Kuma baseline", (db) => applySqlFile(db, fixture("upstream-kuma-baseline.sql"))],
    ["the filled Uptime Kuma end state", (db) => applySqlFile(db, fixture("upstream-kuma-knex-endstate.sql"))],
    [
        "iglo.monitor schema version 1 with public tables",
        (db) => {
            startingSchemas["iglo.monitor schema version 1"].create(db);
            setSchemaVersion(db, 1);
            fill(db);
            applySqlFile(db, fixture("legacy-public-tables.sql"));
        },
    ],
];
for (const [name, { version, create }] of Object.entries(startingSchemas)) {
    databases.push([
        name,
        (db) => {
            create(db);
            if (version !== null) {
                setSchemaVersion(db, version);
            }
            fill(db);
        },
    ]);
}

const failure = "injected failure";

// Stopping before a statement that only reads leaves the same database as stopping before the next write.
const READ = /^\s*(?:SELECT|PRAGMA)\b/i;
// An upgrade adds up to 90 columns to this table, one statement each. Stopping at every tenth is enough.
const MONITOR_COLUMN = /^ALTER TABLE "monitor" ADD COLUMN/;

/** Never waits for the disk, which would take minutes here. The store asks for that when it connects. */
class FastDatabase extends BunDatabase {
    constructor(file: string) {
        super(file, { create: true, strict: true });
    }

    /** Called before each statement. */
    protected step(_sql: string) {}

    override query: BunDatabase["query"] = (sql: string) => {
        this.step(sql);
        return super.query(sql);
    };

    override run: BunDatabase["run"] = (sql, ...bindings) => {
        this.step(sql);
        return super.run(sql.startsWith("PRAGMA synchronous") ? "PRAGMA synchronous = OFF" : sql, ...bindings);
    };
}

/** Fails before the write with the given number. After a crash, every later write fails too. */
class FailingDatabase extends FastDatabase {
    #left: number;
    #crash: boolean;
    #monitorColumns = 0;

    constructor(file: string, failBefore: number, crash: boolean) {
        super(file);
        this.#left = failBefore;
        this.#crash = crash;
    }

    protected override step(sql: string) {
        if (READ.test(sql)) {
            return;
        }
        if (MONITOR_COLUMN.test(sql) && this.#left > 0) {
            this.#monitorColumns += 1;
            if (this.#monitorColumns % 10 !== 1) {
                return;
            }
        }
        this.#left -= 1;
        if (this.#left === 0 || (this.#crash && this.#left < 0)) {
            throw new Error(failure);
        }
    }
}

/** Everything that is stored, with the definition of every table and index. */
function dump(file: string) {
    const db = new BunDatabase(file, { readonly: true, strict: true });
    try {
        const schema = db
            .query<{ name: string; type: string; sql: string | null }, []>(
                "SELECT name, type, sql FROM sqlite_schema ORDER BY name"
            )
            .all();
        const rows = schema
            .filter(({ type }) => type === "table")
            .map(({ name }) => [name, db.query(`SELECT * FROM "${name}" ORDER BY rowid`).all()]);
        return { schema, rows };
    } finally {
        db.close();
    }
}

/** Starts a store on the file, and returns the error of the upgrade instead of throwing it. */
async function start(file: string, databaseFactory = (sqlitePath: string) => new FastDatabase(sqlitePath)) {
    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING, databaseFactory });
    try {
        await store.connect({ sqlitePath: file, templatePath: file, testMode: true });
    } catch (error) {
        return { store, error };
    }
    return { store, error: null };
}

async function upgrade(file: string) {
    const { store, error } = await start(file);
    await store.close();
    expect(error).toBeNull();
}

describe.each(databases)("Starting from %s", (name, create) => {
    let directory: string;
    let original: string;
    let expected: ReturnType<typeof dump>;

    const copy = (name: string) => {
        const file = path.join(directory, name);
        fs.copyFileSync(original, file);
        return file;
    };

    beforeAll(async () => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-interrupted-"));
        original = path.join(directory, "original.db");
        const db = new BunDatabase(original, { create: true, strict: true });
        db.run("PRAGMA synchronous = OFF");
        create(db);
        db.close();
        const file = copy("undisturbed.db");
        await upgrade(file);
        expected = dump(file);
    });

    afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

    test("a second and a third start change nothing", async () => {
        const file = copy("repeated.db");
        await upgrade(file);
        await upgrade(file);
        await upgrade(file);
        expect(dump(file)).toEqual(expected);
    });

    // Both kinds leave the same database behind, so one schema that needs every upgrade is enough for the first.
    const kinds = name === "Uptime Kuma 2.4.0" ? ["fails", "is cut off"] : ["is cut off"];
    test.each(kinds)("an upgrade that %s at any write ends in the same database on the next start", async (kind) => {
        const crash = kind === "is cut off";
        let interrupted = 0;
        let finished = false;
        while (!finished) {
            const file = copy("interrupted.db");
            const { store, error } = await start(
                file,
                (sqlitePath) => new FailingDatabase(sqlitePath, interrupted + 1, crash)
            );
            if (error) {
                interrupted += 1;
                expect(String(error)).toContain(failure);
                if (!crash && store.isOpen()) {
                    expect(await store.getCell("SELECT 1")).toBe(1);
                }
            }
            await store.close();
            finished = error === null;
            await upgrade(file);
            expect(dump(file)).toEqual(expected);
        }
        expect(interrupted).toBeGreaterThan(2);
    });

    test("a disk that is full reports so, and the upgrade works once there is space", async () => {
        let failures = 0;
        let finished = false;
        while (!finished) {
            const file = copy("full.db");
            const { store, error } = await start(file, (sqlitePath) => {
                const db = new FastDatabase(sqlitePath);
                const pages = db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0;
                db.run(`PRAGMA max_page_count = ${pages + failures}`);
                return db;
            });
            if (error) {
                failures += 1;
                expect(String(error)).toContain("database or disk is full");
                expect(await store.getCell("SELECT 1")).toBe(1);
            }
            await store.close();
            finished = error === null;
            await upgrade(file);
            expect(dump(file)).toEqual(expected);
        }
        // The databases of iglo.monitor have free pages left, which is enough for their upgrades.
        expect(failures > 0).toBe(!name.startsWith("iglo.monitor"));
    });
});
