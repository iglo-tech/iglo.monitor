import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createDataDirectory, freePort, listen, startServer } from "@/../test/integration-test/server-process";

describe("server shutdown", () => {
    test.concurrent.each(["SIGTERM", "SIGINT"] as const)(
        "%s stops the server, closes the database, and exits with 0",
        async (signal) => {
            const { directory, databasePath } = createDataDirectory();
            await using server = startServer(directory, freePort());
            await server.waitFor("Listening on");

            server.child.kill(signal);

            expect(await server.exit()).toBe(0);
            expect(server.output.text).toContain(`Called signal: ${signal}`);
            expect(server.output.text).toContain("Database closed");
            expect(server.output.text).toContain("Graceful shutdown successful!");
            expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
        },
        40_000
    );

    test.concurrent("a signal does not wait for the remaining monitors to start", async () => {
        // Starts are 300 to 1000 ms apart, so all of them take at least 30 s.
        const { directory } = createDataDirectory(100);
        await using server = startServer(directory, freePort());
        await server.waitFor("Listening on");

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
            await using server = startServer(directory, freePort());
            await server.waitFor("Listening on");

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

describe("a server that cannot start logs the cause, stops, and exits with 1", () => {
    test.concurrent("when the port is in use", async () => {
        const { directory, databasePath } = createDataDirectory();
        const { port, close } = listen();
        await using server = startServer(directory, port);

        expect(await server.exit()).toBe(1);
        close();
        expect(server.output.text).toContain("EADDRINUSE");
        expect(server.output.text).toContain("Database closed");
        expect(fs.readFileSync(path.join(directory, "error.log"), "utf8")).toContain("EADDRINUSE");
        expect(fs.existsSync(`${databasePath}-wal`)).toBe(false);
    }, 40_000);

    test.concurrent("when the data directory cannot be written", async () => {
        const { directory, databasePath } = createDataDirectory();
        // A path below a file fails for root too, unlike missing permissions.
        await using server = startServer(directory, freePort(), { dataDirectory: path.join(databasePath, "data") });

        expect(await server.exit()).toBe(1);
        expect(server.output.text).toMatch(/ENOTDIR|EEXIST/);
    }, 40_000);

    test.concurrent("when the database is damaged", async () => {
        const { directory, databasePath } = createDataDirectory();
        fs.writeFileSync(databasePath, "not a database".repeat(1000));
        await using server = startServer(directory, freePort());

        expect(await server.exit()).toBe(1);
        expect(server.output.text).toContain("Failed to prepare your database: file is not a database");
    }, 40_000);
});
