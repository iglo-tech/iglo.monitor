import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const projectRoot = path.join(import.meta.dirname, "../..");
const serverCommand = process.env.IGLO_MONITOR_BINARY
    ? [path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)]
    : [process.execPath, path.join(projectRoot, "src/server/server.ts")];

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

interface ProcessOptions {
    /** The whole environment of the server, except the log lines that it hides and the colours of values. */
    env: Record<string, string | undefined>;
    /** Hides nothing by default, because the tests wait for log lines. */
    hideLog?: string;
    cwd?: string;
    onOutput?: (text: string) => void;
}

interface LaunchOptions extends ProcessOptions {
    dataDirectory: string;
    command?: Array<string>;
    /** Only for a test about the port itself. By default the system picks one when the server binds it. */
    port?: number;
    args?: Array<string>;
}

/** Where to keep the output of a new server, if scripts/test/run-backend.ts asks for it to show it after a failure. */
function newLogFile() {
    const directory = process.env.IGLO_TEST_SERVER_LOGS;
    const testFile = path.relative(projectRoot, Bun.main).replaceAll(path.sep, "%");
    return directory ? path.join(directory, `${testFile}@${process.hrtime.bigint()}`) : null;
}

function launchProcess(command: Array<string>, { env, hideLog = "", cwd = projectRoot, onOutput }: ProcessOptions) {
    const child = Bun.spawn(command, {
        cwd,
        // Empty, not missing: Bun would read a missing variable from an .env file.
        env: { ...env, IGLO_MONITOR_HIDE_LOG: hideLog, FORCE_COLOR: undefined, NO_COLOR: undefined },
        stdout: "pipe",
        stderr: "pipe",
    });
    const output = { text: "" };
    const logFile = newLogFile();
    let stdout = "";
    // Only whole lines: a chunk can end in the middle of one, and the other stream can come next.
    const collect = async (stream: ReadableStream<Uint8Array>, onLines: (lines: string) => void) => {
        const decoder = new TextDecoder();
        const add = (lines: string) => {
            output.text += lines;
            onLines(lines);
            if (logFile) {
                fs.appendFileSync(logFile, lines);
            }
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

/**
 * Starts a server. `listening` returns the port that this server reports. A port that a test reserves for it
 * can be taken by the server of another test, which then answers in its place.
 */
export function launchServer({
    dataDirectory,
    command = serverCommand,
    port = 0,
    args = [],
    ...options
}: LaunchOptions) {
    return launchProcess(
        [...command, "--host=127.0.0.1", `--port=${port}`, `--data-dir=${dataDirectory}`, ...args],
        options
    );
}

type ServerOptions = Partial<Pick<LaunchOptions, "dataDirectory" | "env" | "hideLog" | "port" | "args">>;

const environment = (env: ProcessOptions["env"] = {}) => ({
    ...process.env,
    NODE_ENV: "production",
    IGLO_MONITOR_LOG_FORMAT: "",
    ...env,
});

const withDirectory = (server: ReturnType<typeof launchProcess>, directory: string) => ({
    ...server,
    async [Symbol.asyncDispose]() {
        server.child.kill("SIGKILL");
        await server.child.exited;
        fs.rmSync(directory, { recursive: true, force: true });
    },
});

/** Starts a server that is disposed of together with its directory. */
export function startServer(directory: string, { env, ...options }: ServerOptions = {}) {
    return withDirectory(launchServer({ dataDirectory: directory, env: environment(env), ...options }), directory);
}

/** The same with exactly these arguments. */
export function spawnServer(
    directory: string,
    args: Array<string>,
    { env, cwd }: Partial<Pick<ProcessOptions, "env" | "cwd">> = {}
) {
    return withDirectory(launchProcess([...serverCommand, ...args], { env: environment(env), cwd }), directory);
}

export function listen() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    return { port: listener.port, [Symbol.dispose]: () => listener.stop(true) };
}
