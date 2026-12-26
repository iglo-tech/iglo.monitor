import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import fs from "node:fs";
import { createDataDirectory, startServer } from "@/../test/integration-test/server-process";
import { FakeClock } from "@/../test/integration-test/source-server/fake-clock";

test("a stop of the server ends a running check, and stores nothing of it", async () => {
    const asked = Promise.withResolvers<Request>();
    const givenUp = Promise.withResolvers<void>();
    using target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            request.signal.addEventListener("abort", () => givenUp.resolve());
            asked.resolve(request);
            return new Promise<Response>(() => {});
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
    // At once: the clock stands still, so no timeout of the server does this.
    const isGivenUp = await Promise.race([givenUp.promise.then(() => true), Bun.sleep(5000).then(() => false)]);
    expect(isGivenUp).toBe(true);

    let hasExited = false;
    const exitCode = server.exit().finally(() => {
        hasExited = true;
    });
    // Ends the pause between the other steps of the shutdown, not the timeout of the check.
    for (let second = 0; second < 40 && !hasExited; second++) {
        // The clock goes away together with the server.
        await clock.advance(1).catch(() => Bun.sleep(10));
    }
    expect(await exitCode).toBe(0);
    // SQLite deletes this file when the database is closed.
    expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
    using db = new Database(databasePath);
    expect(db.query("SELECT * FROM heartbeat").all()).toEqual([]);
}, 60_000);
