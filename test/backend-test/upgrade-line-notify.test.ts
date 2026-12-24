import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database as BunDatabase } from "bun:sqlite";
import { applySqlFile } from "@/db/schema/sql-utils";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";
import { connectAndUpgrade } from "./starting-schemas";

let directory: string;
let file: string;

beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-line-notify-"));
    file = path.join(directory, "kuma.db");
});

afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
});

test("a notification whose config cannot be read is LINE Notify only by its name", async () => {
    const db = new BunDatabase(file, { create: true, strict: true });
    applySqlFile(db, fs.readFileSync(path.join(import.meta.dirname, "fixtures/upstream-kuma-baseline.sql"), "utf8"));
    db.run("DELETE FROM monitor_notification");
    db.run("DELETE FROM notification");
    db.run(`INSERT INTO notification (id, name, user_id, config) VALUES
        (1, 'My LINE  Notify', 1, '{broken'),
        (2, 'Line notify without config', 1, NULL),
        (3, 'Broken webhook', 1, '{"type":"line-notify"'),
        (4, 'No config', 1, NULL),
        (5, 'Not an object', 1, '"line-notify"')`);
    db.run("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, 1), (1, 3)");
    db.close();

    const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await connectAndUpgrade(store, file);
    const notifications = await store.getAll("SELECT id, config FROM notification ORDER BY id");
    const links = await store.getAll("SELECT notification_id FROM monitor_notification");
    await store.close();

    expect(notifications).toEqual([
        { id: 3, config: '{"type":"line-notify"' },
        { id: 4, config: null },
        { id: 5, config: '"line-notify"' },
    ]);
    expect(links).toEqual([{ notification_id: 3 }]);
});
