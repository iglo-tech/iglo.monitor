import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";

test("a stop between storing a new status and its alert sends the alert once", async () => {
    let alerts = 0;
    let checks = 0;
    using target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            if (request.method === "POST") {
                alerts++;
                return new Response("ok");
            }
            checks++;
            return new Response("", { status: 503 });
        },
    });
    const { directory, databasePath } = createDataDirectory(1);
    const hook = { type: "webhook", webhookURL: `${target.url}hook`, webhookContentType: "json" };
    {
        using db = new Database(databasePath);
        db.run(
            `UPDATE monitor SET type = 'http', url = ?, timeout = 10, maxretries = 0, conditions = '[]',
             accepted_statuscodes_json = '["200-299"]'`,
            [String(target.url)]
        );
        db.run("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'hook', 1, ?)", [JSON.stringify(hook)]);
        db.run("INSERT INTO monitor_notification (monitor_id, notification_id) SELECT id, 1 FROM monitor");
    }
    const held = path.join(directory, "held");
    fs.writeFileSync(held, "");
    const env = {
        BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-held-result.ts")}`,
        TEST_HOLD: held,
    };
    const statuses = () => {
        using db = new Database(databasePath, { readonly: true });
        return db.query("SELECT status FROM heartbeat ORDER BY id").values().flat();
    };
    await using stopped = startServer(directory, { env });
    await stopped.waitFor("The result is stored");
    stopped.child.kill("SIGTERM");
    await stopped.waitFor("Stopping all monitors");
    // The monitor is told to stop right after this line.
    await Bun.sleep(300);
    expect(alerts).toBe(0);
    fs.rmSync(held);
    expect(await stopped.exit()).toBe(0);
    expect(statuses()).toEqual([0]);
    expect(alerts).toBe(1);

    await using restarted = startServer(directory);
    await restarted.waitFor("Failing");
    restarted.child.kill("SIGTERM");
    expect(await restarted.exit()).toBe(0);
    expect(checks).toBe(2);
    expect(statuses()).toEqual([0, 0]);
    expect(alerts).toBe(1);
}, 60_000);
