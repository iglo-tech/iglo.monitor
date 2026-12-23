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
    /** The whole environment of the server, except that it cannot hide log lines. */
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
            // Empty, not missing: Bun would read a missing variable from an .env file.
            env: { ...env, IGLO_MONITOR_HIDE_LOG: "" },
            stdout: "pipe",
            stderr: "pipe",
        }
    );
    const output = { text: "" };
    let stdout = "";
    // Only whole lines: a chunk can end in the middle of one, and the other stream can come next.
    const collect = async (stream: ReadableStream<Uint8Array>, onLines: (lines: string) => void) => {
        const decoder = new TextDecoder();
        const add = (lines: string) => {
            output.text += lines;
            onLines(lines);
            onOutput?.(lines);
            if (process.env.IGLO_TEST_SERVER_OUTPUT) {
                process.stderr.write(lines);
            }
        };
        let rest = "";
        for await (const chunk of stream) {
            rest += decoder.decode(chunk, { stream: true });
            const end = rest.lastIndexOf("\n") + 1;
            add(rest.slice(0, end));
            rest = rest.slice(end);
        }
        add(rest);
    };
    const streams = Promise.all([
        collect(child.stdout, (lines) => {
            stdout += lines;
        }),
        collect(child.stderr, () => {}),
    ]);

    // `child.exitCode` stays null if a signal ended the server.
    let ended = false;
    void child.exited.then(() => {
        ended = true;
    });

    async function exit() {
        const code = await child.exited;
        await streams;
        return code;
    }

    async function waitUntil<T>(find: () => T | null | undefined | false, what: string, timeout = 30_000) {
        const deadline = Date.now() + timeout;
        let found = find();
        while (!found && !ended && Date.now() < deadline) {
            await Bun.sleep(20);
            found = find();
        }
        if (!found && ended) {
            // A process that the server started can keep the streams open.
            await Promise.race([streams, Bun.sleep(1000)]);
            found = find();
        }
        if (!found) {
            const reason = ended ? `exited with ${child.exitCode ?? child.signalCode}` : `did not print ${what}`;
            throw new Error(`The server ${reason}:\n${output.text}`);
        }
        return found;
    }

    return {
        child,
        output,
        exit,
        async waitFor(text: string) {
            await waitUntil(() => output.text.includes(text), `"${text}"`);
        },
        /** Waits until the server listens, and returns its port. */
        async listening(timeout?: number) {
            const [, listeningPort] = await waitUntil(
                () => /Listening on: +https?:\/\/127\.0\.0\.1:(\d+)/.exec(stdout),
                "its port",
                timeout
            );
            return Number(listeningPort);
        },
    };
}

type ServerOptions = Partial<Pick<LaunchOptions, "dataDirectory" | "env" | "port" | "args">>;

/** Starts a server that is disposed of together with its directory. */
export function startServer(directory: string, { env, ...options }: ServerOptions = {}) {
    const server = launchServer({
        dataDirectory: directory,
        env: { ...process.env, NODE_ENV: "production", IGLO_MONITOR_LOG_FORMAT: "", ...env },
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
    return { port: listener.port, [Symbol.dispose]: () => listener.stop(true) };
}
