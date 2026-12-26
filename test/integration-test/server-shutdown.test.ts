import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { applySqlFile } from "@/db/schema/sql-utils";
import { Client, credentials } from "@/../test/integration-test/contracts/harness";
import { createDataDirectory, listen, projectRoot, startServer } from "@/../test/integration-test/server-process";

describe("server shutdown", () => {
    test.concurrent.each(["SIGTERM", "SIGINT"] as const)(
        "%s stops the server, closes the database, and exits with 0",
        async (signal) => {
            const { directory, databasePath } = createDataDirectory();
            await using server = startServer(directory);
            await server.listening();

            server.child.kill(signal);

            expect(await server.exit()).toBe(0);
            expect(server.output.text).toContain(`Called signal: ${signal}`);
            expect(server.output.text).toMatch(/Database closed[^]*Graceful shutdown successful!\n$/);
            expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
        },
        40_000
    );

    test.concurrent("a signal does not wait for the remaining monitors to start", async () => {
        // Starts are 300 to 1000 ms apart, so all of them take at least 30 s.
        const { directory } = createDataDirectory(100);
        await using server = startServer(directory);
        await server.listening();

        const signalledAt = Date.now();
        server.child.kill("SIGTERM");

        expect(await server.exit()).toBe(0);
        expect(Date.now() - signalledAt).toBeLessThan(15_000);
    }, 40_000);

    test.concurrent.each([
        ["SIGINT", "SIGINT", 130],
        ["SIGINT", "SIGTERM", 143],
        ["SIGTERM", "SIGINT", 130],
    ] as const)(
        "%s and then %s exits at once with %p",
        async (first, second, exitCode) => {
            const { directory } = createDataDirectory();
            await using server = startServer(directory);
            await server.listening();

            server.child.kill(first);
            await server.waitFor("Shutdown requested");
            server.child.kill(second);

            expect(await server.exit()).toBe(exitCode);
            expect(server.output.text).toContain(`Called signal: ${first}`);
            expect(server.output.text).not.toContain("Graceful shutdown successful!");
        },
        40_000
    );
});

test("a setting that cannot be read does not keep the server from stopping everything else", async () => {
    const { directory, databasePath } = createDataDirectory();
    await using server = startServer(directory);
    const client = await Client.connect(`ws://127.0.0.1:${await server.listening()}/ws`);
    await client.request("setup", credentials.username, credentials.password);
    await client.login();
    // The server forgets what it has read, so the shutdown asks the database again. It takes a missing table for an
    // empty one, so the test renames a column.
    expect(await client.request("setSettings", { keepDataPeriodDays: 30 }, "")).toMatchObject({ ok: true });
    {
        using db = new Database(databasePath);
        db.run("PRAGMA busy_timeout = 5000");
        db.run("ALTER TABLE setting RENAME COLUMN value TO lost");
    }

    server.child.kill("SIGTERM");

    expect(await server.exit()).toBe(1);
    client.close();
    expect(server.output.text).toMatch(/no such column: value[^]*Stopping all monitors[^]*Database closed/);
    expect(server.output.text).not.toContain("Graceful shutdown successful!");
}, 40_000);

test("the server no longer listens when it closes the database", async () => {
    const { directory, databasePath } = createDataDirectory();
    await using server = startServer(directory);
    const port = await server.listening();
    // Holds the end up: the server waits for the write lock to clear the WAL.
    using other = new Database(databasePath);
    other.run("PRAGMA busy_timeout = 5000");
    other.run("BEGIN IMMEDIATE");

    server.child.kill("SIGTERM");
    await server.waitFor("Closing the database");
    const connection = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } }).then(
        (socket) => {
            socket.end();
            return "accepted";
        },
        () => "refused"
    );
    expect(server.output.text).not.toContain("Database closed");
    other.run("COMMIT");

    expect(connection).toBe("refused");
    expect(await server.exit()).toBe(0);
}, 40_000);

test("a stop tells each client that the server goes away", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory);
    const port = await server.listening();
    const closes = await Promise.all(
        [1, 2].map(async () => {
            const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
            const closed = Promise.withResolvers<{ code: number; reason: string }>();
            socket.addEventListener("close", ({ code, reason }) => closed.resolve({ code, reason }));
            const greeted = Promise.withResolvers<unknown>();
            socket.addEventListener("message", greeted.resolve, { once: true });
            await greeted.promise;
            return closed;
        })
    );

    server.child.kill("SIGTERM");

    // Bun closes the connections that are left with the same code, but with the reason "Server closed".
    const goingAway = { code: 1001, reason: "" };
    expect(await Promise.all(closes.map(({ promise }) => promise))).toEqual([goingAway, goingAway]);
    expect(await server.exit()).toBe(0);
}, 40_000);

test("a server started with port 0 logs the port that it listens on", async () => {
    const { directory } = createDataDirectory();
    await using server = startServer(directory, { port: 0 });

    const port = await server.listening();

    expect(port).toBeGreaterThan(0);
    expect((await fetch(`http://127.0.0.1:${port}/dashboard`)).status).toBe(200);
    expect(server.output.text).toContain(`Listening on:  http://127.0.0.1:${port}\n`);
}, 40_000);

describe("a server that cannot start logs the cause, stops, and exits with 1", () => {
    test.concurrent("when the port is in use", async () => {
        const { directory, databasePath } = createDataDirectory();
        using listener = listen();
        await using server = startServer(directory, { port: listener.port });

        expect(await server.listening().then(() => "listening", String)).toMatch(/exited with 1:[^]*EADDRINUSE/);
        expect(await server.exit()).toBe(1);
        expect(server.output.text).toContain("EADDRINUSE");
        expect(server.output.text).toContain("Database closed");
        expect(server.output.text).not.toContain("Graceful shutdown successful!");
        expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toContain("EADDRINUSE");
        expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
    }, 40_000);

    test.concurrent("when the data directory cannot be written", async () => {
        const { directory, databasePath } = createDataDirectory();
        // A path below a file fails for root too, unlike missing permissions.
        await using server = startServer(directory, { dataDirectory: path.join(databasePath, "data") });

        expect(await server.exit()).toBe(1);
        expect(server.output.text).toMatch(/ENOTDIR|EEXIST/);
    }, 40_000);

    test.concurrent("when the database is damaged", async () => {
        const { directory, databasePath } = createDataDirectory();
        fs.writeFileSync(databasePath, "not a database".repeat(1000));
        await using server = startServer(directory);

        expect(await server.exit()).toBe(1);
        const reason = "Failed to prepare your database: file is not a database";
        expect(server.output.text).toContain(reason);
        expect(server.output.text).not.toMatch(/Listening on|Graceful shutdown/);
        expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toContain(reason);
    }, 40_000);
});

/** A database of Uptime Kuma 2.4 with one user, which this version has to upgrade. */
function createOldDatabase() {
    const { directory, databasePath } = createDataDirectory();
    fs.rmSync(databasePath);
    const schema = path.join(projectRoot, "test/backend-test/fixtures/upstream-kuma-schemas/2.4.sql");
    using db = new Database(databasePath, { create: true });
    applySqlFile(db, fs.readFileSync(schema, "utf8"));
    db.run("INSERT INTO user (username, password) VALUES ('owner', 'hash')");
    return { directory, databasePath };
}

function stored(databasePath: string) {
    using db = new Database(databasePath);
    return {
        users: db.query("SELECT username, password FROM user").all(),
        settings: db.query("SELECT key FROM setting").values().flat(),
        heartbeats: db.query("SELECT id FROM heartbeat").all().length,
    };
}

const upgradeStarted = "Running schema upgrade 001";
const owner = [{ username: "owner", password: "hash" }];

/** A server whose disposal keeps the data directory, so that another one can start in it. */
const startAndKeep = (dataDirectory: string) => startServer(createDataDirectory().directory, { dataDirectory });

describe("while the database is upgraded", () => {
    test.concurrent("a failed upgrade stops the server, and the next start finishes it", async () => {
        const { directory, databasePath } = createOldDatabase();
        {
            using db = new Database(databasePath);
            db.run(
                "CREATE TRIGGER refuse BEFORE INSERT ON setting WHEN NEW.key = 'buna_schema_version' BEGIN SELECT RAISE(ABORT, 'refused by a trigger'); END"
            );
        }
        const reason = "Failed to prepare your database: refused by a trigger";
        {
            await using server = startAndKeep(directory);

            expect(await server.exit()).toBe(1);
            expect(server.output.text).toContain(reason);
            expect(server.output.text).not.toMatch(/Listening on|Loading modules|Graceful shutdown/);
            expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toContain(reason);
        }
        expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
        // Neither the version nor the session secret, which the server creates later.
        expect(stored(databasePath)).toEqual({ users: owner, settings: [], heartbeats: 0 });

        {
            using db = new Database(databasePath);
            db.run("DROP TRIGGER refuse");
        }
        await using server = startServer(directory);
        await server.listening();
        expect(stored(databasePath)).toMatchObject({
            users: owner,
            settings: expect.arrayContaining(["buna_schema_version", "jwtSecret"]),
        });
    }, 60_000);

    test.concurrent("a signal stops it before the server listens, and the next start finishes it", async () => {
        const { directory, databasePath } = createOldDatabase();
        {
            // Holds the upgrade up: it waits for the write lock.
            using other = new Database(databasePath);
            other.run("PRAGMA journal_mode = WAL");
            other.run("BEGIN IMMEDIATE");
            await using server = startAndKeep(directory);
            await server.waitFor(upgradeStarted);

            server.child.kill("SIGTERM");
            await Bun.sleep(300);
            other.run("COMMIT");

            expect(await server.exit()).toBe(0);
            expect(server.output.text).toContain("Called signal: SIGTERM");
            expect(server.output.text).not.toMatch(/Running schema upgrade 002|Listening on/);
            expect(server.output.text).toEndWith("Graceful shutdown successful!\n");
        }
        expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
        expect(stored(databasePath)).toMatchObject({ users: owner, heartbeats: 0 });

        await using server = startServer(directory);
        await server.listening();
        expect(stored(databasePath).settings).toContain("buna_schema_version");
    }, 60_000);
});
