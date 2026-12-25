import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";
import { FakeClock } from "@/../test/integration-test/source-server/fake-clock";

test("a check that is still running when the server stops ends before the database is closed", async () => {
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    using target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
            asked.resolve();
            return answer.promise;
        },
    });
    const { directory, databasePath } = createDataDirectory(1);
    {
        using db = new Database(databasePath);
        db.run(
            `UPDATE monitor SET type = 'http', url = ?, timeout = 60, accepted_statuscodes_json = '["200-299"]',
             conditions = '[]'`,
            [String(target.url)]
        );
    }
    using clock = new FakeClock();
    await using server = startServer(directory, { env: clock.env });
    await asked.promise;

    server.child.kill("SIGTERM");
    await server.waitFor("Stopping all monitors");
    // Ends the pause between the other steps, and gives them all the turns of the event loop that they need.
    for (let second = 0; second < 20; second++) {
        await clock.advance(1);
    }
    // Bug #503: the server waits for the answer instead of ending the check.
    // SQLite deletes this file when the database is closed.
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(true);
    answer.resolve(new Response("ok"));

    let hasExited = false;
    const exitCode = server.exit().finally(() => {
        hasExited = true;
    });
    while (!hasExited) {
        // The clock goes away together with the server.
        await clock.advance(1).catch(() => Bun.sleep(10));
    }
    expect(await exitCode).toBe(0);
    using db = new Database(databasePath);
    expect(db.query("SELECT * FROM heartbeat").all()).toEqual([]);
}, 60_000);
