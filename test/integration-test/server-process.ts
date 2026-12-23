import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const projectRoot = path.join(import.meta.dirname, "../..");
const serverCommand = process.env.IGLO_MONITOR_BINARY
    ? [path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)]
    : [process.execPath, path.join(projectRoot, "src/server/server.ts")];

export function createDataDirectory(monitors = 0) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-server-"));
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

interface SpawnOptions {
    cwd?: string;
    /** An undefined value removes the variable. */
    env?: Record<string, string | undefined>;
}

interface ServerOptions extends SpawnOptions {
    dataDirectory?: string;
    args?: Array<string>;
}

export function startServer(
    directory: string,
    port: number,
    { dataDirectory = directory, args = [], ...options }: ServerOptions = {}
) {
    return spawnServer(
        directory,
        ["--host=127.0.0.1", `--port=${port}`, `--data-dir=${dataDirectory}`, ...args],
        options
    );
}

/** Starts a server with exactly these arguments. Disposing it also removes the directory. */
export function spawnServer(
    directory: string,
    args: Array<string>,
    { cwd = projectRoot, env = {} }: SpawnOptions = {}
) {
    const child = Bun.spawn([...serverCommand, ...args], {
        cwd,
        env: { ...process.env, NODE_ENV: "production", ...env },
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

export function listen() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    return { port: listener.port, close: () => listener.stop(true) };
}

export function freePort() {
    const { port, close } = listen();
    close();
    return port;
}
