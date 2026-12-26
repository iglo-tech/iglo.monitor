/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { setDefaultTimeout, describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database as BunDatabase } from "bun:sqlite";
import { applySqlFile } from "@/db/schema/sql-utils";
import { SQLiteStore } from "@/server/sqlite-store";
import { LATEST_SCHEMA_VERSION, SCHEMA_VERSION_KEY } from "@/server/db-migrations";
import { record, string } from "@/../test/integration-test/contracts/harness";
import type { Fields } from "@/../test/integration-test/contracts/harness";
import { connectAndUpgrade, storedVersion } from "./starting-schemas";

setDefaultTimeout(30_000);

const projectRoot = path.join(import.meta.dirname, "../..");
const baselineFixturePath = path.join(import.meta.dirname, "fixtures/upstream-kuma-baseline.sql");
const knexEndstateFixturePath = path.join(import.meta.dirname, "fixtures/upstream-kuma-knex-endstate.sql");
const templatePath = path.join(projectRoot, "out/kuma.db");
const smtpConfig =
    '{"type":"smtp","smtpHost":"mail.example.invalid","smtpPort":2525,"smtpSecure":false,"smtpFrom":"sender@example.invalid","smtpTo":"recipient@example.invalid"}';

function loadSqlFixture(dbPath: string, sql: string) {
    if (fs.existsSync(dbPath)) {
        fs.unlinkSync(dbPath);
    }

    const db = new BunDatabase(dbPath, { create: true, strict: true });
    try {
        applySqlFile(db, sql);
    } finally {
        db.close();
    }
}

function readSettingValue(dbPath: string, key: string) {
    const db = new BunDatabase(dbPath, { readonly: true });
    try {
        return db.query<{ value: string }, [string]>('SELECT value FROM setting WHERE "key" = ?').get(key)?.value;
    } finally {
        db.close();
    }
}

function readUserCount(dbPath: string) {
    const db = new BunDatabase(dbPath, { readonly: true });
    try {
        return db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM user").get()?.count;
    } finally {
        db.close();
    }
}

type StoreOptions = NonNullable<ConstructorParameters<typeof SQLiteStore>[0]>;
type StoreDatabase = ReturnType<NonNullable<StoreOptions["databaseFactory"]>>;

async function readConfig(store: SQLiteStore, notificationID: number) {
    const config = await store.getCell("SELECT config FROM notification WHERE id = ?", [notificationID]);
    return record(JSON.parse(string(config)));
}

describe("Upstream Kuma upgrade", () => {
    let dir: string;
    let store: SQLiteStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-upgrade-"));
        const dbPath = path.join(dir, "kuma.db");
        const sql = fs.readFileSync(baselineFixturePath, "utf8");
        loadSqlFixture(dbPath, sql);

        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);
    });

    afterEach(async () => {
        await store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("upgrades upstream Kuma data to the final schema version", async () => {
        expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);

        const schemaVersion = await store.getCell('SELECT value FROM setting WHERE "key" = ?', [SCHEMA_VERSION_KEY]);
        expect(schemaVersion).toBe(String(LATEST_SCHEMA_VERSION));

        const gamedigGame = await store.getCell("SELECT game FROM monitor WHERE name = ?", ["GameDig TF2"]);
        expect(gamedigGame).toBe("teamfortress2");

        const snmpOperator = await store.getCell("SELECT json_path_operator FROM monitor WHERE name = ?", [
            "SNMP monitor",
        ]);
        expect(snmpOperator).toBe("==");

        expect(
            await store.getAll("SELECT id, name, active, user_id, is_default, config FROM notification ORDER BY id")
        ).toEqual([
            {
                id: 4,
                name: "Existing SMTP",
                active: 1,
                user_id: null,
                is_default: 0,
                config: smtpConfig,
            },
        ]);
        expect(
            await store.getAll(
                `SELECT id, monitor_id, notification_id, last_notification_at, last_notification_attempt_at
                 FROM monitor_notification
                 ORDER BY id`
            )
        ).toEqual([
            {
                id: 4,
                monitor_id: 1,
                notification_id: 4,
                last_notification_at: null,
                last_notification_attempt_at: null,
            },
        ]);

        const domainExpiryDisabled = await store.getCell(
            "SELECT domain_expiry_notification FROM monitor WHERE name = ?",
            ["GameDig TF2"]
        );
        expect(Number(domainExpiryDisabled)).toBe(0);

        const parsedDomainExpiryDisabled = await store.getCell(
            "SELECT domain_expiry_notification FROM monitor WHERE name = ?",
            ["Unsupported domain expiry"]
        );
        expect(Number(parsedDomainExpiryDisabled)).toBe(0);
    });
});

describe("Resend interval migration", () => {
    let dir: string;
    let store: SQLiteStore | undefined;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-resend-migration-"));
        const dbPath = path.join(dir, "kuma.db");
        loadSqlFixture(dbPath, fs.readFileSync(baselineFixturePath, "utf8"));

        const db = new BunDatabase(dbPath, { create: true, strict: true });
        try {
            db.run("ALTER TABLE monitor ADD COLUMN resend_interval INTEGER NOT NULL DEFAULT 0");
            db.run("UPDATE monitor SET interval = 20, resend_interval = 31 WHERE id = 1");
            db.run('INSERT INTO setting ("key", value) VALUES (?, ?)', [SCHEMA_VERSION_KEY, "1"]);
        } finally {
            db.close();
        }
    });

    afterEach(async () => {
        if (store) {
            await store.close();
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("moves legacy resend cadence to the notification configuration", async () => {
        const dbPath = path.join(dir, "kuma.db");
        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);

        expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);
        expect(await readConfig(store, 4)).toMatchObject({
            resendInterval: 11,
        });
        expect(
            await store.getAll("SELECT name FROM pragma_table_info('monitor') WHERE name IN (?, ?, ?)", [
                "resend_interval",
                "last_notification_at",
                "last_notification_attempt_at",
            ])
        ).toEqual([]);
    });

    test.each([
        ["last", [3, 0]],
        ["first", [0, 3]],
        ["between others", [3, 0, 5]],
    ])(
        "keeps repeats disabled when the linked monitor without repeats comes %s",
        async (_position, resendIntervals) => {
            const dbPath = path.join(dir, "kuma.db");
            const db = new BunDatabase(dbPath, { create: true, strict: true });
            try {
                db.run("DELETE FROM monitor_notification");
                for (const resendInterval of resendIntervals) {
                    const { lastInsertRowid } = db.run(
                        "INSERT INTO monitor (name, type, user_id, interval, resend_interval) VALUES ('Linked', 'http', 1, 60, ?)",
                        [resendInterval]
                    );
                    db.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 4)", [
                        lastInsertRowid,
                    ]);
                }
            } finally {
                db.close();
            }

            store = new SQLiteStore();
            await connectAndUpgrade(store, dbPath);

            expect(await readConfig(store, 4)).not.toHaveProperty("resendInterval");
        }
    );

    test("takes only heartbeats that sent a notification as the last one", async () => {
        const time = "2026-08-07 12:00:00.000";
        const cases = [
            { name: "important down", important: 1, status: 0, downCount: 3, sent: true },
            { name: "important up", important: 1, status: 1, downCount: 0, sent: true },
            { name: "important pending", important: 1, status: 2, downCount: 0, sent: false },
            { name: "important maintenance", important: 1, status: 3, downCount: 0, sent: false },
            { name: "repeated down", important: 0, status: 0, downCount: 0, sent: true },
            { name: "counted down", important: 0, status: 0, downCount: 1, sent: false },
            { name: "unimportant up", important: 0, status: 1, downCount: 0, sent: false },
        ];
        const dbPath = path.join(dir, "kuma.db");
        const db = new BunDatabase(dbPath, { create: true, strict: true });
        try {
            db.run("DELETE FROM monitor_notification");
            db.run(`CREATE TABLE heartbeat (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                monitor_id INTEGER NOT NULL,
                status INTEGER NOT NULL,
                time DATETIME NOT NULL,
                important BOOLEAN NOT NULL DEFAULT 0,
                down_count INTEGER NOT NULL DEFAULT 0
            )`);
            for (const { name, important, status, downCount } of cases) {
                const { lastInsertRowid } = db.run(
                    "INSERT INTO monitor (name, type, user_id, interval) VALUES (?, 'http', 1, 60)",
                    [name]
                );
                db.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 4)", [
                    lastInsertRowid,
                ]);
                db.run(
                    "INSERT INTO heartbeat (monitor_id, status, time, important, down_count) VALUES (?, ?, ?, ?, ?)",
                    [lastInsertRowid, status, time, important, downCount]
                );
            }
        } finally {
            db.close();
        }

        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);

        expect(
            await store.getAll(
                `SELECT monitor.name, last_notification_at AS sent, last_notification_attempt_at AS attempted
                 FROM monitor_notification JOIN monitor ON monitor.id = monitor_id ORDER BY monitor.id`
            )
        ).toEqual(cases.map(({ name, sent }) => ({ name, sent: sent ? time : null, attempted: sent ? time : null })));
    });

    test("upgrades version 2 without rewriting unrelated rows, indexes, or foreign keys", async () => {
        const dbPath = path.join(dir, "kuma.db");
        const sql = fs
            .readFileSync(path.join(projectRoot, "src/db/schema/current.sql"), "utf8")
            .replace(
                ", `last_notification_at` datetime default null, `last_notification_attempt_at` datetime default null",
                ""
            );
        loadSqlFixture(dbPath, sql);
        const db = new BunDatabase(dbPath, { strict: true });
        db.run("ALTER TABLE monitor ADD COLUMN resend_interval INTEGER");
        db.run('INSERT INTO setting ("key", value) VALUES (?, ?)', [SCHEMA_VERSION_KEY, "2"]);
        db.run(
            "INSERT INTO monitor (id, name, interval, resend_interval) VALUES (1, 'short', 1, 1), (2, 'long', 20, 31), (3, 'unset', 20, NULL), (4, 'unlinked', 20, 4), (5, 'fallback', 0, 3)"
        );
        db.run(
            "INSERT INTO notification (id, name, config) VALUES (1, 'shared', '{}'), (2, 'disabled', '{}'), (3, 'unlinked', '{}'), (4, 'malformed', '{broken'), (5, 'short', '{}'), (6, 'fallback', '{}')"
        );
        db.run(
            "INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1,1), (2,1), (1,2), (3,2), (2,4), (1,5), (5,6)"
        );
        const indexes = db
            .query<Fields, []>("SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name")
            .all();
        const monitorKeys = db.query<Fields, []>("PRAGMA foreign_key_list(monitor)").all();
        const relationKeys = db.query<Fields, []>("PRAGMA foreign_key_list(monitor_notification)").all();
        const monitorRows = db.query<Fields, []>("SELECT id, name, interval FROM monitor ORDER BY id").all();
        const relations = db
            .query<Fields, []>("SELECT id, monitor_id, notification_id FROM monitor_notification ORDER BY id")
            .all();
        db.close();

        store = new SQLiteStore();
        for (let start = 0; start < 2; start++) {
            await connectAndUpgrade(store, dbPath);
            expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);
            expect(
                await store.getAll("SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name")
            ).toEqual(indexes);
            expect(await store.getAll("PRAGMA foreign_key_list(monitor)")).toEqual(monitorKeys);
            expect(await store.getAll("PRAGMA foreign_key_list(monitor_notification)")).toEqual(relationKeys);
            expect(await store.getAll("PRAGMA foreign_key_check")).toEqual([]);
            expect(await store.getAll("SELECT id, name, interval FROM monitor ORDER BY id")).toEqual(monitorRows);
            expect(
                await store.getAll("SELECT id, monitor_id, notification_id FROM monitor_notification ORDER BY id")
            ).toEqual(relations);
            expect(
                (await store.getAll("SELECT config FROM notification ORDER BY id")).map(({ config }) => config)
            ).toEqual(['{"resendInterval":11}', "{}", "{}", "{broken", '{"resendInterval":1}', '{"resendInterval":3}']);
            expect(
                await store.getCell("SELECT COUNT(*) FROM pragma_table_info('monitor') WHERE name = 'resend_interval'")
            ).toBe(0);
            await store.close();
        }
    });

    test("converts existing resend values while importing Kuma v2", async () => {
        const dbPath = path.join(dir, "kuma.db");
        const sql = fs.readFileSync(knexEndstateFixturePath, "utf8");
        loadSqlFixture(dbPath, sql);
        const db = new BunDatabase(dbPath, { strict: true });
        db.run("ALTER TABLE monitor ADD COLUMN resend_interval INTEGER NOT NULL DEFAULT 0");
        db.run("UPDATE monitor SET interval = 20, resend_interval = 4 WHERE id = 1");
        db.run("UPDATE notification SET name = 'Existing SMTP', config = ? WHERE id = 1", ['{"type":"smtp"}']);
        db.close();

        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);
        expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);
        expect(await readConfig(store, 1)).toEqual({
            type: "smtp",
            resendInterval: 2,
        });
    });

    test("preserves the configured push cadence and the latest legacy resend reset", async () => {
        const dbPath = path.join(dir, "kuma.db");
        const db = new BunDatabase(dbPath, { create: true, strict: true });
        try {
            db.run("UPDATE monitor SET type = 'push', interval = 300, resend_interval = 6 WHERE id = 1");
            db.run(`CREATE TABLE heartbeat (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                monitor_id INTEGER NOT NULL,
                status INTEGER NOT NULL,
                time DATETIME NOT NULL,
                important BOOLEAN NOT NULL DEFAULT 0,
                down_count INTEGER NOT NULL DEFAULT 0
            )`);
            db.run("INSERT INTO heartbeat (monitor_id, status, time, important, down_count) VALUES (1, 0, ?, 1, 0)", [
                "2026-08-07 12:00:00.000",
            ]);
            db.run("INSERT INTO heartbeat (monitor_id, status, time, important, down_count) VALUES (1, 0, ?, 0, 1)", [
                "2026-08-07 12:00:10.000",
            ]);
            db.run("INSERT INTO heartbeat (monitor_id, status, time, important, down_count) VALUES (1, 0, ?, 0, 0)", [
                "2026-08-07 12:00:20.000",
            ]);
        } finally {
            db.close();
        }

        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);

        expect(await readConfig(store, 4)).toMatchObject({
            resendInterval: 30,
        });
        expect(
            await store.getRow(
                "SELECT last_notification_at, last_notification_attempt_at FROM monitor_notification WHERE monitor_id = 1 AND notification_id = 4"
            )
        ).toEqual({
            last_notification_at: "2026-08-07 12:00:20.000",
            last_notification_attempt_at: "2026-08-07 12:00:20.000",
        });
        expect(
            await store.getAll("SELECT name FROM pragma_table_info('monitor') WHERE name IN (?, ?, ?)", [
                "resend_interval",
                "last_notification_at",
                "last_notification_attempt_at",
            ])
        ).toEqual([]);
    });
});

describe("Upstream Kuma Knex end-state", () => {
    let dir: string;
    let store: SQLiteStore;

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-knex-endstate-"));
        const dbPath = path.join(dir, "kuma.db");
        const sql = fs.readFileSync(knexEndstateFixturePath, "utf8");
        loadSqlFixture(dbPath, sql);

        expect(readSettingValue(dbPath, SCHEMA_VERSION_KEY)).toBeUndefined();

        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);
    });

    afterEach(async () => {
        await store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("001-upstream-baseline runs when marker columns exist but the schema-version setting is absent", async () => {
        expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);

        const gamedigGame = await store.getCell("SELECT game FROM monitor WHERE name = ?", ["GameDig TF2"]);
        expect(gamedigGame).toBe("teamfortress2");

        const snmpOperator = await store.getCell("SELECT json_path_operator FROM monitor WHERE name = ?", [
            "SNMP monitor",
        ]);
        expect(snmpOperator).toBe("==");

        expect(await store.getCell("SELECT COUNT(*) FROM notification")).toBe(0);
        expect(await store.getCell("SELECT COUNT(*) FROM monitor_notification")).toBe(0);

        const domainExpiryDisabled = await store.getCell(
            "SELECT domain_expiry_notification FROM monitor WHERE name = ?",
            ["GameDig TF2"]
        );
        expect(Number(domainExpiryDisabled)).toBe(0);
    });
});

describe("Fresh iglo.monitor template", () => {
    let dir: string;
    let store: SQLiteStore | undefined;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-fresh-"));
    });

    afterEach(async () => {
        if (store) {
            await store.close();
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("pre-seeded template skips upgrade and does not mutate schema version", async () => {
        const dbPath = path.join(dir, "kuma.db");
        fs.copyFileSync(templatePath, dbPath);

        const beforeVersion = readSettingValue(dbPath, SCHEMA_VERSION_KEY);
        expect(beforeVersion).toBe(String(LATEST_SCHEMA_VERSION));

        const beforeUserCount = readUserCount(dbPath);

        store = new SQLiteStore();
        await connectAndUpgrade(store, dbPath);

        expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);
        expect(await store.getCell("SELECT COUNT(*) FROM user")).toBe(beforeUserCount);
        expect(await store.getCell("SELECT COUNT(*) FROM notification")).toBe(0);
    });
});

describe("Upgrade transaction recovery", () => {
    test("rolls back when the first data-phase statement fails and remains usable", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-upgrade-first-error-"));
        const dbPath = path.join(dir, "kuma.db");
        loadSqlFixture(dbPath, fs.readFileSync(baselineFixturePath, "utf8"));
        let insideTransaction = false;
        let failFirstDataStatement = true;
        const store = new SQLiteStore({
            databaseFactory(sqlitePath, options) {
                const db: StoreDatabase = new BunDatabase(sqlitePath, options);
                return {
                    query(sql) {
                        const statement = db.query(sql);
                        return {
                            all: (...params) => statement.all(...params),
                            get: (...params) => statement.get(...params),
                            run(...params) {
                                if (
                                    insideTransaction &&
                                    failFirstDataStatement &&
                                    /^\s*UPDATE status_page SET analytics_type/.test(sql)
                                ) {
                                    failFirstDataStatement = false;
                                    throw new Error("forced first upgrade data statement failure");
                                }
                                return statement.run(...params);
                            },
                        };
                    },
                    run(sql, ...params) {
                        const result = db.run(sql, ...params);
                        if (sql === "BEGIN IMMEDIATE") {
                            insideTransaction = true;
                        } else if (sql === "COMMIT" || sql === "ROLLBACK") {
                            insideTransaction = false;
                        }
                        return result;
                    },
                    close: db.close.bind(db),
                    get inTransaction() {
                        return db.inTransaction;
                    },
                };
            },
        });

        try {
            await expect(connectAndUpgrade(store, dbPath)).rejects.toThrow(
                "forced first upgrade data statement failure"
            );
            expect(store.isOpen()).toBe(true);
            await expect(store.getCell("SELECT 1")).resolves.toBe(1);
            await expect(store.transact(() => ({ commit: false, result: "usable" }))).resolves.toBe("usable");
            expect(await storedVersion(store)).toBeNull();
        } finally {
            await store.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
