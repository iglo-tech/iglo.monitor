import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.join(import.meta.dirname, "../..");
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

function startServer(directory: string, port: number) {
    const child = Bun.spawn(
        [process.execPath, "src/server/server.ts", "--host=127.0.0.1", `--port=${port}`, `--data-dir=${directory}`],
        { cwd: projectRoot, env: { ...process.env, NODE_ENV: "production" }, stdout: "pipe", stderr: "pipe" }
    );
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

    test.concurrent("a second signal exits without waiting for the shutdown", async () => {
        const { directory } = createDataDirectory();
        await using server = startServer(directory, freePort());
        await server.waitFor("Listening on");

        server.child.kill("SIGINT");
        await server.waitFor("Shutdown requested");
        server.child.kill("SIGINT");

        expect(await server.exit()).toBe(130);
        expect(server.output.text).not.toContain("Graceful shutdown successful!");
    }, 40_000);

    test.concurrent("a server that failed to start reports the error and still stops on a signal", async () => {
        const { directory } = createDataDirectory();
        const { port, close } = listen();
        await using server = startServer(directory, port);
        await server.waitFor("EADDRINUSE");

        server.child.kill("SIGTERM");

        expect(await server.exit()).toBe(0);
        expect(server.output.text).toContain("Database closed");
        close();
    }, 40_000);
});
