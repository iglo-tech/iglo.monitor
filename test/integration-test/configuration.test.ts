import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    createDataDirectory,
    listen,
    projectRoot,
    spawnServer,
    startServer,
} from "@/../test/integration-test/server-process";

setDefaultTimeout(60_000);

const isBinary = Boolean(process.env.IGLO_MONITOR_BINARY);
const timeout = 40_000;

// The names that the environment of the test run could set.
const unset = {
    HOST: undefined,
    PORT: undefined,
    IGLO_MONITOR_HOST: undefined,
    IGLO_MONITOR_PORT: undefined,
    DATA_DIR: undefined,
    SSL_KEY: undefined,
    SSL_CERT: undefined,
    SSL_KEY_PASSPHRASE: undefined,
    IGLO_MONITOR_SSL_KEY: undefined,
    IGLO_MONITOR_SSL_CERT: undefined,
    IGLO_MONITOR_SSL_KEY_PASSPHRASE: undefined,
    IGLO_MONITOR_WS_ORIGIN_CHECK: undefined,
    IGLO_MONITOR_IS_CONTAINER: undefined,
    IGLO_MONITOR_CLOUDFLARED_TOKEN: undefined,
    IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN: undefined,
};

/** Shell scripts that shadow the programs a server looks up on its PATH. */
function withPrograms(directory: string, programs: Record<string, string>) {
    const bin = path.join(directory, "bin");
    fs.mkdirSync(bin);
    for (const [name, script] of Object.entries(programs)) {
        fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    return `${bin}:${process.env.PATH}`;
}

function freePort() {
    using listener = listen();
    return listener.port;
}

async function waitForFile(file: string) {
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(file)) {
        if (Date.now() > deadline) {
            throw new Error(`The server did not create ${file}`);
        }
        await Bun.sleep(20);
    }
    return fs.readFileSync(file, "utf8");
}

function addMonitor(databasePath: string, columns: Record<string, string | number>) {
    const db = new Database(databasePath);
    const values = {
        name: "configuration",
        active: 1,
        interval: 60,
        kafka_producer_brokers: "[]",
        kafka_producer_sasl_options: "{}",
        rabbitmq_nodes: "[]",
        ...columns,
    };
    const names = Object.keys(values);
    db.run(
        `INSERT INTO monitor (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        Object.values(values)
    );
    db.close();
}

function countHeartbeats(databasePath: string) {
    const db = new Database(databasePath, { readonly: true });
    const [[count]] = db.query("SELECT COUNT(*) FROM heartbeat").values();
    db.close();
    return Number(count);
}

describe("host and port", () => {
    test.concurrent.each([
        ["the arguments win over every variable", ["--host=127.0.0.2", "--port=A"], {}, "127.0.0.2", "A"],
        ["IGLO_MONITOR_HOST and IGLO_MONITOR_PORT win over HOST and PORT", [], {}, "127.0.0.3", "B"],
        [
            "HOST and PORT are the last choice",
            [],
            { IGLO_MONITOR_HOST: undefined, IGLO_MONITOR_PORT: undefined },
            "127.0.0.4",
            "C",
        ],
        [
            "an empty host and a port that is not a number are skipped",
            ["--host=", "--port=none"],
            { IGLO_MONITOR_HOST: "", IGLO_MONITOR_PORT: "" },
            "127.0.0.4",
            "C",
        ],
    ] as const)(
        "%s",
        async (_name, args, env, host, portName) => {
            const { directory } = createDataDirectory();
            const ports = { A: freePort(), B: freePort(), C: freePort() };
            await using server = spawnServer(
                directory,
                [...args.map((arg: string) => arg.replace("--port=A", `--port=${ports.A}`)), `--data-dir=${directory}`],
                {
                    env: {
                        ...unset,
                        HOST: "127.0.0.4",
                        PORT: String(ports.C),
                        IGLO_MONITOR_HOST: "127.0.0.3",
                        IGLO_MONITOR_PORT: String(ports.B),
                        ...env,
                    },
                }
            );
            const url = `http://${host}:${ports[portName]}`;
            await server.waitFor(`Listening on:  ${url}`);

            expect((await fetch(`${url}/dashboard`)).status).toBe(200);
        },
        timeout
    );
});

describe("data directory", () => {
    test.concurrent(
        "DATA_DIR wins over --data-dir, and the server creates it with its subdirectories",
        async () => {
            const { directory } = createDataDirectory();
            const chosen = path.join(directory, "nested/chosen");
            const ignored = path.join(directory, "ignored");
            await using server = startServer(directory, {
                dataDirectory: ignored,
                env: { ...unset, DATA_DIR: chosen },
            });
            await server.waitFor("Listening on");

            expect(server.output.text).toContain(`Data Dir: ${chosen}\n`);
            expect(fs.readdirSync(chosen)).toEqual(expect.arrayContaining(["docker-tls", "kuma.db", "screenshots"]));
            expect(fs.existsSync(ignored)).toBe(false);
        },
        timeout
    );

    test.concurrent(
        "a relative --data-dir starts at the working directory",
        async () => {
            const { directory } = createDataDirectory();
            const relative = path.relative(projectRoot, directory);
            await using server = startServer(directory, { dataDirectory: relative, env: unset });
            await server.waitFor("Listening on");

            expect(server.output.text).toContain(`Data Dir: ${relative}\n`);
            expect(fs.existsSync(path.join(directory, "screenshots"))).toBe(true);
        },
        timeout
    );

    // The executable uses the directory it is in and never runs in development mode.
    test.concurrent.skipIf(isBinary).each([
        ["production", "feature/one", "./data/"],
        ["development", "feature/one", "data/dev-data/feature/one/"],
        ["development", "main", "./data/"],
        ["development", null, "./data/"],
    ] as const)(
        "without a choice in %s on branch %p it is %s",
        async (mode, branch, expected) => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-checkout-"));
            fs.symlinkSync(path.join(projectRoot, "dist"), path.join(directory, "dist"));
            const git = (...args: Array<string>) =>
                Bun.spawnSync(["git", "-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
                    cwd: directory,
                });
            git("init", "--initial-branch", branch ?? "main");
            git("commit", "--allow-empty", "--no-verify", "--message", "test");
            if (branch === null) {
                git("checkout", "--detach");
            }
            await using server = spawnServer(directory, ["--host=127.0.0.1", "--port=0"], {
                cwd: directory,
                env: { ...unset, NODE_ENV: mode },
            });
            await server.waitFor("Listening on");

            expect(server.output.text).toContain(`Data Dir: ${expected}\n`);
            expect(fs.existsSync(path.join(directory, expected, "kuma.db"))).toBe(true);
        },
        timeout
    );
});

test.concurrent(
    "--data-dir without a value stops the start before anything is written",
    async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-no-value-"));
        fs.symlinkSync(path.join(projectRoot, "dist"), path.join(directory, "dist"));
        fs.mkdirSync(path.join(directory, "true"));
        await using server = spawnServer(directory, ["--port=0", "--data-dir"], {
            cwd: directory,
            env: unset,
        });

        expect(await server.exit()).toBe(1);
        // Without a data directory there is no error.log, so the console gets the details as well.
        expect(server.output.text).toMatch(/_tag: "DataDirectoryError",\s+message: "--data-dir needs a value\."/);
        expect(server.output.text).toMatch(/The server did not start: --data-dir needs a value\.\s*$/);
        expect(fs.readdirSync(directory).sort()).toEqual(["dist", "true"]);
        expect(fs.readdirSync(path.join(directory, "true"))).toEqual([]);
    },
    timeout
);

// The executable never runs in development mode.
test.concurrent.skipIf(isBinary).each(["SIGTERM", "SIGINT"] as const)(
    "%s while the server looks up the branch exits with 0",
    async (signal) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-early-signal-"));
        fs.symlinkSync(path.join(projectRoot, "dist"), path.join(directory, "dist"));
        const started = path.join(directory, "git-started");
        const PATH = withPrograms(directory, { git: `touch "${started}"; sleep 1; echo main` });
        await using server = spawnServer(directory, ["--port=0"], {
            cwd: directory,
            env: { ...unset, NODE_ENV: "development", PATH },
        });
        await waitForFile(started);
        server.child.kill(signal);

        expect(await server.exit()).toBe(0);
        expect(server.output.text).toContain(`Called signal: ${signal}`);
    },
    timeout
);

describe("demo mode", () => {
    test.concurrent(
        "raises a shorter interval to 20 seconds",
        async () => {
            const { directory, databasePath } = createDataDirectory();
            addMonitor(databasePath, { type: "manual", manual_status: 1, interval: 1 });
            await using server = startServer(directory, { args: ["--demo"], env: unset });
            await server.waitFor("beat interval too low, reset to 20s");
            await Bun.sleep(3000);

            expect(countHeartbeats(databasePath)).toBe(1);
        },
        timeout
    );

    test.concurrent(
        "is off by default",
        async () => {
            const { directory, databasePath } = createDataDirectory();
            addMonitor(databasePath, { type: "manual", manual_status: 1, interval: 1 });
            await using server = startServer(directory, { env: unset });
            await server.waitFor("Listening on");
            const deadline = Date.now() + 30_000;
            while (countHeartbeats(databasePath) < 2 && Date.now() < deadline) {
                await Bun.sleep(50);
            }

            expect(countHeartbeats(databasePath)).toBeGreaterThanOrEqual(2);
            expect(server.output.text).not.toContain("beat interval too low");
        },
        timeout
    );
});

async function upgradeStatus(port: number, origin: string) {
    const response = await fetch(`http://127.0.0.1:${port}/ws`, {
        headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            Origin: origin,
        },
    });
    return response.status;
}

describe("WebSocket origin check", () => {
    test.concurrent.each([
        [undefined, 403],
        ["", 403],
        ["cors-like", 403],
        ["BYPASS", 403],
        ["bypass", 101],
    ] as const)(
        "IGLO_MONITOR_WS_ORIGIN_CHECK=%p answers a foreign origin with %d",
        async (value, status) => {
            const { directory } = createDataDirectory();
            await using server = startServer(directory, {
                env: { ...unset, IGLO_MONITOR_WS_ORIGIN_CHECK: value },
            });
            const port = await server.listening();

            expect(await upgradeStatus(port, "http://other.example")).toBe(status);
            expect(await upgradeStatus(port, `http://127.0.0.1:${port}`)).toBe(101);
            expect(server.output.text.includes("WebSocket Origin Check: bypass")).toBe(value === "bypass");
        },
        timeout
    );
});

describe("frame protection", () => {
    test.concurrent.each([
        ["stays on by default", [], {}, "SAMEORIGIN"],
        ["is removed by the argument", ["--disable-frame-sameorigin"], {}, null],
        ["is removed by the variable", [], { IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN: "1" }, null],
        ["stays on if the argument is false", ["--disable-frame-sameorigin=false"], {}, "SAMEORIGIN"],
        ["stays on if the variable is 0", [], { IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN: "0" }, "SAMEORIGIN"],
    ] as const)(
        "%s",
        async (_name, args, env, header) => {
            const { directory } = createDataDirectory();
            await using server = startServer(directory, { args: [...args], env: { ...unset, ...env } });
            const port = await server.listening();

            const response = await fetch(`http://127.0.0.1:${port}/dashboard`);
            expect(response.headers.get("X-Frame-Options")).toBe(header);
        },
        timeout
    );
});

describe("environment", () => {
    test.concurrent(
        "reaches child processes together with the defaults the server sets",
        async () => {
            const { directory, databasePath } = createDataDirectory();
            const file = path.join(directory, "ping-environment");
            const secrets = {
                IGLO_MONITOR_CLOUDFLARED_TOKEN: "a-secret-token",
                IGLO_MONITOR_SSL_KEY_PASSPHRASE: "a-secret-passphrase",
                SSL_KEY_PASSPHRASE: "a-secret-passphrase",
                notification_proxy: "http://a-secret-proxy",
                NOTIFICATION_PROXY: "http://a-secret-proxy",
            };
            addMonitor(databasePath, { type: "ping", hostname: "127.0.0.1" });
            const PATH = withPrograms(directory, { ping: `env > "${file}.tmp" && mv "${file}.tmp" "${file}"` });
            await using _server = startServer(directory, {
                env: { ...unset, PATH, NODE_ENV: undefined, CONFIGURATION_TEST: "from the parent", ...secrets },
            });

            const lines = (await waitForFile(file)).split("\n");
            expect(lines).toContain("CONFIGURATION_TEST=from the parent");
            expect(lines).toContain("IGLO_MONITOR_WS_ORIGIN_CHECK=cors-like");
            expect(lines.filter((line) => line.includes("a-secret"))).toEqual([]);
            // The build replaces NODE_ENV in the executable, so it has nothing to set.
            expect(lines.includes("NODE_ENV=production")).toBe(!isBinary);
        },
        timeout
    );

    test.concurrent(
        "IGLO_MONITOR_IS_CONTAINER starts the container services",
        async () => {
            const { directory } = createDataDirectory();
            const file = path.join(directory, "sudo-arguments");
            const PATH = withPrograms(directory, { sudo: `echo "$@" > "${file}.tmp" && mv "${file}.tmp" "${file}"` });
            await using _server = startServer(directory, {
                env: { ...unset, PATH, IGLO_MONITOR_IS_CONTAINER: "1" },
            });

            expect(await waitForFile(file)).toBe("service nscd start\n");
        },
        timeout
    );

    test.concurrent.each([
        ["the argument", ["--cloudflared-token=from-argument"], "from-argument"],
        ["the variable", [], "from-variable"],
    ] as const)(
        "the tunnel starts with the token from %s",
        async (_name, args, token) => {
            const { directory } = createDataDirectory();
            const file = path.join(directory, "cloudflared-token");
            const PATH = withPrograms(directory, {
                cloudflared: `env > "${file}.tmp" && mv "${file}.tmp" "${file}"`,
            });
            await using _server = startServer(directory, {
                args: [...args],
                env: { ...unset, PATH, IGLO_MONITOR_CLOUDFLARED_TOKEN: "from-variable" },
            });

            const lines = (await waitForFile(file)).split("\n");
            expect(lines).toContain(`TUNNEL_TOKEN=${token}`);
            expect(lines.filter((line) => line.startsWith("IGLO_MONITOR_CLOUDFLARED_TOKEN"))).toEqual([]);
        },
        timeout
    );

    test.concurrent(
        "a stop of the server ends the tunnel, also one that ignores it",
        async () => {
            const { directory } = createDataDirectory();
            const file = path.join(directory, "cloudflared-process");
            const PATH = withPrograms(directory, {
                cloudflared: `trap '' INT TERM; echo $$ > "${file}.tmp" && mv "${file}.tmp" "${file}"; while :; do sleep 0.1; done`,
            });
            await using server = startServer(directory, {
                args: ["--cloudflared-token=token"],
                env: { ...unset, PATH },
            });
            const pid = Number(await waitForFile(file));
            expect(() => process.kill(pid, 0)).not.toThrow();
            server.child.kill("SIGTERM");

            expect(await server.exit()).toBe(0);
            expect(() => process.kill(pid, 0)).toThrow("ESRCH");
        },
        timeout
    );

    test.concurrent(
        "a token option without a value is ignored, and the stored token stays",
        async () => {
            const { directory, databasePath } = createDataDirectory();
            const stored = () => {
                using db = new Database(databasePath);
                return db.query("SELECT value FROM setting WHERE key = 'cloudflaredTunnelToken'").get();
            };
            {
                using db = new Database(databasePath);
                db.run("INSERT INTO setting (key, value) VALUES ('cloudflaredTunnelToken', '\"stored-token\"')");
            }
            const file = path.join(directory, "cloudflared-token");
            const PATH = withPrograms(directory, {
                cloudflared: `echo "$TUNNEL_TOKEN" > "${file}.tmp" && mv "${file}.tmp" "${file}"`,
            });
            await using server = startServer(directory, {
                args: ["--cloudflared-token"],
                env: { ...unset, PATH },
            });
            await server.waitFor("--cloudflared-token has no value, so it is ignored.");

            expect((await waitForFile(file)).trim()).toBe("stored-token");
            expect(stored()).toEqual({ value: '"stored-token"' });
        },
        timeout
    );

    test.concurrent(
        "IGLO_MONITOR_LOG_RESPONSE_BODY_MONITOR_ID logs the body of that monitor only",
        async () => {
            using target = Bun.serve({
                hostname: "127.0.0.1",
                port: 0,
                fetch: (request) => new Response(`body of ${new URL(request.url).pathname}`),
            });
            const { directory, databasePath } = createDataDirectory();
            for (const id of [1, 2]) {
                addMonitor(databasePath, {
                    id,
                    type: "http",
                    method: "GET",
                    url: `http://127.0.0.1:${target.port}/${id}`,
                    accepted_statuscodes_json: '["200-299"]',
                });
            }
            await using server = startServer(directory, {
                env: { ...unset, IGLO_MONITOR_LOG_RESPONSE_BODY_MONITOR_ID: "2" },
            });
            await server.waitFor("body of /2");

            expect(server.output.text).not.toContain("body of /1");
        },
        timeout
    );

    test.skipIf(!isBinary)("the executable does not contain the snapshot routes of the browser tests", () => {
        const executable = fs.readFileSync(path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY ?? ""));
        // A text that every build has, so that a changed format of the executable fails here.
        expect(executable.includes("WebSocket upgrade rejected.")).toBe(true);
        for (const text of ["restore-sqlite-snapshot", "Snapshot restore and recovery failed"]) {
            expect([text, executable.includes(text)]).toEqual([text, false]);
        }
    });

    test.concurrent.skipIf(!isBinary)(
        "NODE_ENV cannot switch the executable to development mode",
        async () => {
            const { directory } = createDataDirectory();
            await using server = startServer(directory, { env: { ...unset, NODE_ENV: "development" } });
            const port = await server.listening();

            expect(server.output.text).toContain("Env: production");
            for (const route of ["sqlite-snapshot-state", "take-sqlite-snapshot", "restore-sqlite-snapshot"]) {
                const { status } = await fetch(`http://127.0.0.1:${port}/_e2e/${route}`);
                expect([route, status]).toEqual([route, 404]);
            }
        },
        timeout
    );
});
