import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.join(import.meta.dirname, "../..");
const serverCommand = process.env.IGLO_MONITOR_BINARY
    ? [path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)]
    : [process.execPath, "src/server/server.ts"];

export function createDataDirectory(monitors = 0) {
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

interface LaunchOptions {
    dataDirectory: string;
    /** The whole environment of the server. */
    env: Record<string, string | undefined>;
    command?: Array<string>;
    cwd?: string;
    /** Only for a test about the port itself. By default the system picks one when the server binds it. */
    port?: number;
    args?: Array<string>;
    onOutput?: (text: string) => void;
}

/**
 * Starts a server. `listening` returns the port that this server reports. A port that a test reserves for it
 * can be taken by the server of another test, which then answers in its place.
 */
export function launchServer({
    dataDirectory,
    env,
    command = serverCommand,
    cwd = projectRoot,
    port = 0,
    args = [],
    onOutput,
}: LaunchOptions) {
    const child = Bun.spawn(
        [...command, "--host=127.0.0.1", `--port=${port}`, `--data-dir=${dataDirectory}`, ...args],
        {
            cwd,
            env,
            stdout: "pipe",
            stderr: "pipe",
        }
    );
    const output = { text: "" };
    const collect = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
            const text = decoder.decode(chunk, { stream: true });
            output.text += text;
            onOutput?.(text);
            if (process.env.IGLO_CONTRACT_DEBUG) {
                process.stderr.write(text);
            }
        }
    };
    const streams = Promise.all([collect(child.stdout), collect(child.stderr)]);

    async function exit() {
        const code = await child.exited;
        await streams;
        return code;
    }

    async function waitForMatch(pattern: RegExp, timeout = 30_000) {
        const deadline = Date.now() + timeout;
        let match = pattern.exec(output.text);
        while (!match && child.exitCode === null && Date.now() < deadline) {
            await Bun.sleep(20);
            match = pattern.exec(output.text);
        }
        if (!match && child.exitCode !== null) {
            await streams;
            match = pattern.exec(output.text);
        }
        if (!match) {
            const reason = child.exitCode === null ? `did not print ${pattern}` : `exited with ${child.exitCode}`;
            throw new Error(`The server ${reason}:\n${output.text}`);
        }
        return match;
    }

    return {
        child,
        output,
        exit,
        async waitFor(text: string) {
            await waitForMatch(new RegExp(RegExp.escape(text)));
        },
        /** Waits until the server listens, and returns its port. */
        async listening(timeout?: number) {
            // A chunk of output can end in the middle of the port.
            const [, listeningPort] = await waitForMatch(/Listening on:\s+https?:\/\/127\.0\.0\.1:(\d+)\D/, timeout);
            return Number(listeningPort);
        },
    };
}

type ServerOptions = Partial<Pick<LaunchOptions, "dataDirectory" | "env" | "port" | "args">>;

/** Starts a server that is disposed of together with its directory. */
export function startServer(directory: string, { env, ...options }: ServerOptions = {}) {
    const server = launchServer({
        dataDirectory: directory,
        env: { ...process.env, NODE_ENV: "production", ...env },
        ...options,
    });
    return {
        ...server,
        async [Symbol.asyncDispose]() {
            server.child.kill("SIGKILL");
            await server.child.exited;
            fs.rmSync(directory, { recursive: true, force: true });
        },
    };
}

export function listen() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    return { port: listener.port, close: () => listener.stop(true) };
}
