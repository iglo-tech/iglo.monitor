import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.join(import.meta.dirname, "../..");
const serverCommand = process.env.IGLO_MONITOR_BINARY
    ? [path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)]
    : [process.execPath, "src/server/server.ts"];

function createDataDirectory(monitors = 0) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-shutdown-"));
    const databasePath = path.join(directory, "kuma.db");
    fs.copyFileSync(path.join(projectRoot, "out/kuma.db"), databasePath);
    const db = new Database(databasePath);
    db.run("INSERT INTO setting (key, value) VALUES ('checkUpdate', 'false')");
    for (let id = 1; id <= monitors; id++) {
        db.run(
            `INSERT INTO monitor (id, name, active, interval, type, kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes)
             VALUES (?, 'manual', 1, 60, 'manual', '[]', '{}', '[]')`,
            [id]
        );
    }
    db.close();
    return { directory, databasePath };
}

function startServer(directory: string, port: number, dataDirectory = directory) {
    const child = Bun.spawn([...serverCommand, "--host=127.0.0.1", `--port=${port}`, `--data-dir=${dataDirectory}`], {
        cwd: projectRoot,
        env: { ...process.env, NODE_ENV: "production" },
        stdout: "pipe",
        stderr: "pipe",
    });
    const output = { text: "" };
    const collect = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
            output.text += decoder.decode(chunk, { stream: true });
        }
    };
    const streams = Promise.all([collect(child.stdout), collect(child.stderr)]);
    return {
        child,
        output,
        async [Symbol.asyncDispose]() {
            child.kill("SIGKILL");
            await child.exited;
            fs.rmSync(directory, { recursive: true, force: true });
        },
        async exit() {
            const code = await child.exited;
            await streams;
            return code;
        },
        async waitFor(text: string) {
            const deadline = Date.now() + 30_000;
            while (!output.text.includes(text)) {
                if (Date.now() > deadline || child.exitCode !== null) {
                    throw new Error(`The server did not print "${text}":\n${output.text}`);
                }
                await Bun.sleep(20);
            }
        },
    };
}

function listen() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    return { port: listener.port, close: () => listener.stop(true) };
}

function freePort() {
    const { port, close } = listen();
    close();
    return port;
}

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
        await using server = startServer(directory, freePort(), path.join(databasePath, "data"));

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
