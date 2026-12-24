import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database as BunDatabase } from "bun:sqlite";
import { expectedTableColumns } from "@/db/schema/expected-schema";
import { LATEST_SCHEMA_VERSION } from "@/server/db-migrations";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";
import { setSchemaVersion, startingSchemas, storedVersion } from "./starting-schemas";

const tables = expectedTableColumns as Record<string, Array<string>>;
const heartbeatTime = "2025-10-21 12:00:00.000";

type ColumnInfo = { name: string; type: string };

function sampleValue(table: string, { name, type }: ColumnInfo, position: number) {
    if (table === "monitor" && name === "snmp_version") {
        return "3";
    }
    if (/bool/i.test(type)) {
        // The caller saves both values, because column defaults are 0 or 1.
        return position % 2;
    }
    if (/int|real|float|double/i.test(type)) {
        return 1000 + position;
    }
    return `${table}.${name}`;
}

describe.each(Object.entries(startingSchemas))("Starting from %s", (_name, { version, create }) => {
    let dir: string;
    let dbPath: string;
    let store: SQLiteStore;

    async function connect() {
        store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        await store.connect({ sqlitePath: dbPath, templatePath: dbPath, testMode: true });
    }

    beforeAll(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-upgrade-path-"));
        dbPath = path.join(dir, "kuma.db");
        const db = new BunDatabase(dbPath, { create: true, strict: true });
        try {
            db.run("PRAGMA synchronous = OFF");
            create(db);
            if (version !== null) {
                setSchemaVersion(db, version);
            }
            db.run("INSERT INTO user (id, username, password) VALUES (1, 'synthetic', 'unused')");
            db.run("INSERT INTO monitor (id, name, type, user_id) VALUES (1, 'existing', 'http', 1)");
            db.run(
                "INSERT INTO heartbeat (id, monitor_id, status, msg, time, important) VALUES (1, 1, 0, 'down', ?, 1)",
                [heartbeatTime]
            );
        } finally {
            db.close();
        }
        await connect();
    });

    afterAll(async () => {
        await store.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    test("has every mapped column and keeps the existing rows after the upgrade and a restart", async () => {
        for (let start = 0; start < 2; start++) {
            expect(await storedVersion(store)).toBe(LATEST_SCHEMA_VERSION);
            for (const [table, columns] of Object.entries(tables)) {
                const actual = await store.getCol(`SELECT name FROM pragma_table_info('${table}')`);
                expect({ table, missing: columns.filter((column) => !actual.includes(column)) }).toEqual({
                    table,
                    missing: [],
                });
            }
            expect(await store.getAll("SELECT id, name, type, user_id FROM monitor")).toEqual([
                { id: 1, name: "existing", type: "http", user_id: 1 },
            ]);
            expect(
                await store.getAll(
                    "SELECT id, monitor_id, status, msg, time, important, retries, response FROM heartbeat"
                )
            ).toEqual([
                {
                    id: 1,
                    monitor_id: 1,
                    status: 0,
                    msg: "down",
                    time: heartbeatTime,
                    important: 1,
                    retries: 0,
                    response: null,
                },
            ]);
            expect(await store.getAll("PRAGMA foreign_key_check")).toEqual([]);
            await store.close();
            await connect();
        }
    });

    test.each(Object.keys(tables))("saves and loads every mapped column of %s", async (table) => {
        await store.exec("PRAGMA foreign_keys = OFF");
        const columns = (await store.getAll(`PRAGMA table_info("${table}")`)) as Array<ColumnInfo>;
        const mapped = tables[table].filter((column) => column !== "id");

        for (const offset of [0, 1]) {
            const expected: Record<string, unknown> = {};
            const model = store.createModel(table);
            for (const [position, name] of mapped.entries()) {
                const column = columns.find((candidate) => candidate.name === name) as ColumnInfo;
                expected[name] = sampleValue(table, column, position + offset);
                model[name] = expected[name];
            }

            const id = await store.saveModel(model);
            const selected = mapped.map((column) => `"${column}"`).join(", ");
            const readRow = () => store.getRow(`SELECT ${selected} FROM "${table}" WHERE id = ?`, [id]);
            expect(await readRow()).toEqual(expected);

            const loaded = await store.load(table, id);
            expect(loaded).toBeInstanceOf(SQLITE_MODEL_MAPPING[table as keyof typeof SQLITE_MODEL_MAPPING] ?? Object);
            await store.saveModel(loaded!);
            expect(await readRow()).toEqual(expected);
            await store.deleteModel(loaded!);
        }
    });
});
