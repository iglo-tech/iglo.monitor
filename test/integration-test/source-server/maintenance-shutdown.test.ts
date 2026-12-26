import { Database } from "bun:sqlite";
import { expect, onTestFinished, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";

// The one maintenance that has to recover from a failure is the restore of a snapshot, which only a development server has.
test("maintenance that fails while the server stops recovers and answers before the database is closed", async () => {
    const { directory, databasePath } = createDataDirectory();
    const { directory: control } = createDataDirectory();
    onTestFinished(() => fs.rmSync(control, { recursive: true, force: true }));
    const hold = path.join(control, "hold");
    await using server = startServer(directory, {
        env: {
            NODE_ENV: "development",
            BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-failed-reload.ts")}`,
            TEST_HOLD: hold,
        },
    });
    const url = `http://127.0.0.1:${await server.listening()}/_e2e`;
    expect((await fetch(`${url}/take-sqlite-snapshot`)).status).toBe(200);
    {
        using db = new Database(databasePath);
        db.run("PRAGMA busy_timeout = 5000");
        db.run("INSERT INTO setting (key, value) VALUES ('later', '1')");
    }

    fs.writeFileSync(hold, "");
    const restored = fetch(`${url}/restore-sqlite-snapshot`).then(
        ({ status }) => status,
        () => "no answer"
    );
    await server.waitFor("Reading the monitors is held");
    server.child.kill("SIGTERM");
    await server.waitFor("Stopping all monitors");
    // Longer than the server takes to stop everything else.
    await Bun.sleep(3500);
    fs.rmSync(hold);

    expect(await server.exit()).toBe(0);
    expect(await restored).toBe(500);
    expect(server.output.text).not.toContain("ManagedRuntime disposed");
    using db = new Database(databasePath);
    expect(db.query("SELECT value FROM setting WHERE key = 'later'").values()).toEqual([["1"]]);
    expect(fs.readdirSync(directory).filter((name) => /e2e-(backup|restore)/.test(name))).toEqual([]);
}, 60_000);
