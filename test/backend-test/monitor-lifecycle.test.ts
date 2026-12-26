import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as BunDatabase } from "bun:sqlite";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { number, record, string } from "@/../test/integration-test/contracts/harness";
import type { Fields, Json } from "@/../test/integration-test/contracts/harness";
import { launchServer } from "@/../test/integration-test/server-process";
import { chromium } from "playwright-core";
import { MAX_INTERVAL_SECOND } from "@/constants";

const projectRoot = path.join(import.meta.dirname, "../..");
const binaryPath = process.env.IGLO_MONITOR_BINARY ? path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY) : null;
const standaloneBinary = process.env.IGLO_MONITOR_STANDALONE_BINARY === "1";
// The Chromium of Playwright, which startApp puts on PATH under this name.
const browserExecutable = "chromium";
const credentials = { username: "monitor-test", password: "monitor-test-password" };

interface TargetRequest {
    url: string | undefined;
    method: string | undefined;
    body: string;
    authorization: string | undefined;
    proxyAuthorization: string | Array<string> | undefined;
    contentType: string | undefined;
    lifecycleHeader: string | Array<string> | undefined;
}

let appServer: ReturnType<typeof launchServer> | undefined;
let appPort = 0;
let dataDir = "";
let envProxyUrl = "";
let targetUrl = "";
let connection: Awaited<ReturnType<typeof connectRealtime>> | null = null;
let targetBarrier: ReturnType<typeof armTargetBarrier> | null = null;
let appNoProxy = "";
const proxyRequests: Array<{ url: string; proxyAuthorization: string | null }> = [];
const envProxyRequests: Array<string | undefined> = [];
const targetRequests: Array<TargetRequest> = [];
const appLogs: Array<string> = [];
const targetServer = startTargetServer();
const proxyServer = startProxyServer();
const envProxyServer = startRejectingEnvProxyServer();
let standaloneDir: string | undefined;
let standaloneBinaryPath: string | undefined;
const parentProxyEnv = Object.fromEntries(
    ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].map((name) => [name, process.env[name]])
);

/** The connection that is open now. A restart replaces it. */
const realtime = {
    get events() {
        return connected().events;
    },
    mark: () => connected().mark(),
    request: (event: string, ...args: Array<unknown>) => connected().request(event, ...args),
    waitFor: (event: string, predicate: (args: Array<Json>) => boolean, after?: number, timeout?: number) =>
        connected().waitFor(event, predicate, after, timeout),
};

function connected() {
    if (!connection) {
        throw new Error("The test is not connected to iglo.monitor");
    }
    return connection;
}

function appPID() {
    if (!appServer) {
        throw new Error("iglo.monitor was not started");
    }
    return appServer.child.pid;
}

function appRuns() {
    return appServer?.child.exitCode === null;
}

function withTimeout<T>(promise: Promise<T>, timeout: number, message: string) {
    let timeoutID: Timer | undefined;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timeoutID = setTimeout(() => reject(new Error(message)), timeout);
        }),
    ]).finally(() => clearTimeout(timeoutID));
}

function listen(server: net.Server) {
    return new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
    });
}

function portOf(server: net.Server) {
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new TypeError("The server has no port");
    }
    return address.port;
}

async function closeServer(server: net.Server) {
    if (server.listening) {
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
        });
    }
}

async function createHangingTcpServer() {
    const arrived = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
        sockets.add(socket);
        arrived.resolve();
        // A socket that nobody reads does not notice that the client closed it.
        socket.resume();
        socket.on("close", () => {
            sockets.delete(socket);
            closed.resolve();
        });
    });
    const destroySockets = () => {
        for (const socket of sockets) {
            socket.destroy();
        }
    };
    await listen(server);
    return {
        port: portOf(server),
        requestArrived: arrived.promise,
        socketClosed: closed.promise,
        destroySockets,
        async close() {
            destroySockets();
            await closeServer(server);
        },
    };
}

type HangingTcpServer = Awaited<ReturnType<typeof createHangingTcpServer>>;

async function createHangingUdpServer() {
    const arrived = Promise.withResolvers<{ message: Buffer; sender: dgram.RemoteInfo }>();
    const server = dgram.createSocket("udp4");
    const requests: Array<string> = [];
    server.on("message", (message, sender) => {
        requests.push(message.toString("hex"));
        arrived.resolve({ message, sender });
    });
    await new Promise<void>((resolve) => {
        server.bind(0, "127.0.0.1", resolve);
    });
    return {
        port: server.address().port,
        requestArrived: arrived.promise,
        requests,
        /** Turns the SNMP request into its own answer, with an empty value. */
        async answerSnmp() {
            const { message, sender } = await arrived.promise;
            const answer = Buffer.from(message);
            const type = answer.indexOf("public") + "public".length;
            expect(answer[type]).toBe(0xa0);
            answer[type] = 0xa2;
            server.send(answer, sender.port, sender.address);
        },
        close: () =>
            new Promise<void>((resolve) => {
                server.close(resolve);
            }),
    };
}

function processTable() {
    const result = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,pgid=,command="], {
        stdout: "pipe",
        stderr: "pipe",
    });
    if (result.exitCode !== 0) {
        throw new Error(`ps failed: ${Buffer.from(result.stderr).toString()}`);
    }
    return Buffer.from(result.stdout)
        .toString()
        .split("\n")
        .flatMap((line) => [...line.trim().matchAll(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/g)])
        .map(([, pid, ppid, pgid, command = ""]) => ({
            pid: Number(pid),
            ppid: Number(ppid),
            pgid: Number(pgid),
            command,
        }));
}

function descendantProcesses(parentPID: number) {
    const rows = processTable();
    const descendants = new Set([parentPID]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const row of rows) {
            if (descendants.has(row.ppid) && !descendants.has(row.pid)) {
                descendants.add(row.pid);
                changed = true;
            }
        }
    }
    return rows.filter((row) => row.pid !== parentPID && descendants.has(row.pid));
}

function preparePendingBrowserWrapper() {
    const executable = path.join(dataDir, "pending-chromium");
    const pidFile = path.join(dataDir, "pending-browser-pids");
    fs.rmSync(pidFile, { force: true });
    fs.writeFileSync(
        executable,
        '#!/bin/sh\ntrap \'\' TERM\nprintf \'%s\\n\' "$$" > "$IGLO_MONITOR_PENDING_BROWSER_PID_FILE"\nsh -c \'sleep 300 & printf "%s\\n" "$!" >> "$IGLO_MONITOR_PENDING_BROWSER_PID_FILE"; wait\' &\nprintf \'%s\\n\' "$!" >> "$IGLO_MONITOR_PENDING_BROWSER_PID_FILE"\nwait\n'
    );
    fs.chmodSync(executable, 0o755);
    return { executable, pidFile };
}

async function pendingBrowserProcesses(pidFile: string) {
    await withTimeout(
        (async () => {
            while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, "utf8").trim().split("\n").length < 3) {
                await Bun.sleep(10);
            }
        })(),
        10_000,
        "pending Chromium wrapper did not spawn its process tree"
    );
    const pids = fs.readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
    const processGroup = processTable().find((process) => process.pid === pids[0])?.pgid;
    if (!processGroup) {
        throw new Error("pending Chromium wrapper exited before its process group was observed");
    }
    return { processGroup, pids };
}

function processGroupSurvives(processGroup: number) {
    return processTable().some((process) => process.pgid === processGroup);
}

function startTargetServer() {
    return http.createServer((req, res) => {
        const chunks: Array<Buffer> = [];
        req.on("data", (chunk) => chunks.push(chunk));
        const answer = async () => {
            const body = Buffer.concat(chunks).toString();
            targetRequests.push({
                url: req.url,
                method: req.method,
                body,
                authorization: req.headers.authorization,
                proxyAuthorization: req.headers["proxy-authorization"],
                contentType: req.headers["content-type"],
                lifecycleHeader: req.headers["x-lifecycle"],
            });

            if (req.url === "/first") {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("first target");
                return;
            }
            if (req.url === "/barrier") {
                targetBarrier?.arrive();
                await targetBarrier?.wait;
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("released target");
                return;
            }
            if (req.url === "/edited") {
                const valid =
                    req.method === "POST" &&
                    req.headers.authorization === "Basic dXNlcjpwYXNz" &&
                    req.headers["x-lifecycle"] === "edited" &&
                    req.headers["content-type"] === "application/json" &&
                    body === '{"version":"edited"}';
                res.writeHead(valid ? 200 : 401, { "Content-Type": "application/json" });
                res.end(JSON.stringify(valid ? { version: "edited" } : { error: "invalid request" }));
                return;
            }
            if (req.url === "/keyword") {
                res.writeHead(200, { "Content-Type": "text/plain" });
                res.end("response contains lifecycle-keyword");
                return;
            }
            if (req.url === "/json") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ service: { status: "green" } }));
                return;
            }
            if (req.url === "/status") {
                res.writeHead(418, { "Content-Type": "text/plain" });
                res.end("teapot");
                return;
            }

            res.writeHead(404);
            res.end("not found");
        };
        req.on("end", () => void answer());
    });
}

function armTargetBarrier() {
    const arrival = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const barrier = {
        arrive: arrival.resolve,
        arrived: arrival.promise,
        release: release.resolve,
        wait: release.promise,
    };
    targetBarrier = barrier;
    return barrier;
}

function startProxyServer() {
    return http.createServer((req, res) => {
        let target: URL;
        try {
            target = new URL(req.url ?? "");
        } catch {
            res.writeHead(400);
            res.end("absolute proxy URL required");
            return;
        }

        proxyRequests.push({
            url: target.toString(),
            proxyAuthorization: req.headers["proxy-authorization"] ?? null,
        });
        if (target.hostname !== "127.0.0.1") {
            res.writeHead(502);
            res.end("public network disabled by fixture");
            return;
        }

        const chunks: Array<Buffer> = [];
        req.on("data", (chunk) => chunks.push(chunk));
        const answer = async () => {
            const headers = new Headers(Object.entries(req.headers).map(([name, value]) => [name, String(value)]));
            headers.delete("host");
            headers.delete("proxy-connection");
            headers.delete("proxy-authorization");
            headers.delete("content-length");
            const body = Buffer.concat(chunks);
            const response = await fetch(target, {
                method: req.method,
                headers,
                body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
            });
            res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
            res.end(await response.arrayBuffer());
        };
        req.on("end", () => void answer());
    });
}

function startRejectingEnvProxyServer() {
    return http.createServer((req, res) => {
        envProxyRequests.push(req.url);
        res.writeHead(502);
        res.end("environment proxy must not receive assigned monitor traffic");
    });
}

async function startApp() {
    const {
        BUN_INSTALL: _bunInstall,
        NODE_PATH: _nodePath,
        IGLO_MONITOR_IS_CONTAINER: _isContainer,
        ...env
    } = process.env;
    appServer = launchServer({
        ...(standaloneBinaryPath && { command: [standaloneBinaryPath] }),
        cwd: standaloneDir ?? projectRoot,
        dataDirectory: dataDir,
        args: ["--test"],
        env: {
            ...env,
            PATH: `${path.join(dataDir, "bin")}${path.delimiter}${env.PATH}`,
            NODE_ENV: binaryPath ? "production" : "development",
            HTTP_PROXY: envProxyUrl,
            HTTPS_PROXY: envProxyUrl,
            NO_PROXY: appNoProxy,
            IGLO_MONITOR_WS_ORIGIN_CHECK: "bypass",
            IGLO_MONITOR_LOG_FORMAT: "json",
            IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC: "1",
            IGLO_MONITOR_PENDING_BROWSER_PID_FILE: path.join(dataDir, "pending-browser-pids"),
        },
        onOutput: (text) => appLogs.push(text),
    });
    appPort = await appServer.listening();
}

async function stopApp() {
    connection?.close();
    connection = null;
    const appProcess = appServer?.child;
    if (!appServer || !appProcess || appProcess.exitCode !== null) {
        return;
    }
    appProcess.kill("SIGTERM");
    try {
        await withTimeout(appProcess.exited, 6000, "iglo.monitor did not stop after SIGTERM");
    } catch {
        appProcess.kill("SIGKILL");
        await appProcess.exited;
    }
    await appServer.exit();
}

async function connectRealtime() {
    const socket = new WebSocket(`ws://127.0.0.1:${appPort}/ws`);
    const callbacks = new Map<Json, { resolve: (reply: Json) => void; reject: (error: Error) => void }>();
    const events: Array<{ event: Json; args: Array<Json> }> = [];
    const waiters = new Set<{
        event: string;
        predicate: (args: Array<Json>) => boolean;
        resolve: (args: Array<Json>) => void;
    }>();
    let nextID = 1;

    const ready = new Promise<void>((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
        socket.addEventListener("message", (event) => {
            const message = record(JSON.parse(String(event.data)));
            if (message.type === "event") {
                const item = { event: message.event, args: list(message.args || []) };
                events.push(item);
                for (const waiter of waiters) {
                    if (waiter.event === item.event && waiter.predicate(item.args)) {
                        waiters.delete(waiter);
                        waiter.resolve(item.args);
                    }
                }
                if (message.event === "loginRequired") {
                    resolve();
                }
            } else if ((message.type === "reply" || message.type === "error") && message.id) {
                const callback = callbacks.get(message.id);
                if (callback) {
                    callbacks.delete(message.id);
                    if (message.type === "error") {
                        callback.reject(new Error(String(message.message)));
                    } else {
                        callback.resolve(list(message.args || [])[0]);
                    }
                }
            }
        });
    });

    await withTimeout(ready, 10_000, "WebSocket handlers were not ready");
    return {
        events,
        close: () => socket.close(),
        mark: () => events.length,
        request(event: string, ...args: Array<unknown>) {
            const id = String(nextID++);
            const reply = new Promise<Json>((resolve, reject) => {
                callbacks.set(id, { resolve, reject });
            });
            socket.send(JSON.stringify({ type: "event", event, args, id }));
            return withTimeout(reply, 10_000, `No reply for WebSocket event ${event}`).then(record);
        },
        waitFor(event: string, predicate: (args: Array<Json>) => boolean, after = 0, timeout = 10_000) {
            const found = events.slice(after).find((item) => item.event === event && predicate(item.args));
            if (found) {
                return Promise.resolve(found.args);
            }
            const pending = new Promise<Array<Json>>((resolve) => {
                waiters.add({ event, predicate, resolve });
            });
            return withTimeout(pending, timeout, `No matching WebSocket event ${event}`);
        },
    };
}

function list(value: Json) {
    if (!Array.isArray(value)) {
        throw new TypeError(`Expected an array, got ${JSON.stringify(value)}`);
    }
    return value;
}

async function login({ setup = false } = {}) {
    connection = await connectRealtime();
    if (setup) {
        expect((await realtime.request("setup", credentials.username, credentials.password)).ok).toBe(true);
    }
    expect(
        (
            await realtime.request("login", {
                username: credentials.username,
                password: credentials.password,
                token: "",
            })
        ).ok
    ).toBe(true);
}

async function restartApp(noProxy: string) {
    await stopApp();
    appNoProxy = noProxy;
    await startApp();
    await login();
}

async function reconnectAndGetProxyList() {
    connection?.close();
    connection = null;
    await login();
    const proxies = realtime.events.filter((item) => item.event === "proxyList").at(-1)?.args[0] ?? [];
    return list(proxies).map(record);
}

function proxyIn(proxies: Array<Fields>, id: Json) {
    return record(proxies.find((proxy) => proxy.id === id));
}

async function monitorOf(monitorID: Json) {
    return record((await realtime.request("getMonitor", monitorID)).monitor);
}

function updateMonitorAssignment(monitorID: Json, proxyID: number | null, { ignoreTls = false } = {}) {
    const db = new BunDatabase(path.join(dataDir, "kuma.db"), { strict: true });
    try {
        db.exec("PRAGMA foreign_keys = OFF");
        db.run("UPDATE monitor SET proxy_id = ?, ignore_tls = ? WHERE id = ?", [
            proxyID,
            ignoreTls ? 1 : 0,
            number(monitorID),
        ]);
    } finally {
        db.close();
    }
}

function queryMonitorStorage(monitorID: Json) {
    const db = new BunDatabase(path.join(dataDir, "kuma.db"), { readonly: true, strict: true });
    try {
        return db
            .query(
                `SELECT timeout, typeof(timeout) AS timeout_type,
                        interval, typeof(interval) AS interval_type,
                        retry_interval, typeof(retry_interval) AS retry_interval_type,
                        maxretries, typeof(maxretries) AS maxretries_type,
                        maxredirects, typeof(maxredirects) AS maxredirects_type,
                        port, typeof(port) AS port_type
                 FROM monitor WHERE id = ?`
            )
            .get(number(monitorID));
    } finally {
        db.close();
    }
}

function countMonitors() {
    const db = new BunDatabase(path.join(dataDir, "kuma.db"), { readonly: true, strict: true });
    try {
        return record(db.query("SELECT COUNT(*) AS count FROM monitor").get()).count;
    } finally {
        db.close();
    }
}

function queryScreenshotDelay(monitorID: Json) {
    const db = new BunDatabase(path.join(dataDir, "kuma.db"), { readonly: true, strict: true });
    try {
        return record(db.query("SELECT screenshot_delay FROM monitor WHERE id = ?").get(number(monitorID)))
            .screenshot_delay;
    } finally {
        db.close();
    }
}

function updateMonitorStorage(monitorID: Json, values: Record<string, string | number>) {
    const db = new BunDatabase(path.join(dataDir, "kuma.db"), { strict: true });
    try {
        const assignments = Object.keys(values)
            .map((column) => `"${column}" = ?`)
            .join(", ");
        db.run(`UPDATE monitor SET ${assignments} WHERE id = ?`, [...Object.values(values), number(monitorID)]);
    } finally {
        db.close();
    }
}

function insertForeignProxy(port: number) {
    const db = new BunDatabase(path.join(dataDir, "kuma.db"), { strict: true });
    try {
        db.run("INSERT OR IGNORE INTO user (username, password, active) VALUES (?, ?, 1)", [
            "foreign-proxy-owner",
            "not-used",
        ]);
        const owner = record(db.query("SELECT id FROM user WHERE username = ?").get("foreign-proxy-owner"));
        const proxy = db.run(
            "INSERT INTO proxy (user_id, protocol, host, port, auth, username, password, active, `default`) VALUES (?, 'http', '127.0.0.1', ?, 1, ?, ?, 1, 0)",
            [number(owner.id), port, "foreign-user%@:/żółw", "foreign-password%@:/密碼"]
        );
        return Number(proxy.lastInsertRowid);
    } finally {
        db.close();
    }
}

function monitorPayload(overrides: Fields = {}): Fields {
    return {
        type: "http",
        name: "Lifecycle monitor",
        parent: null,
        url: `${targetUrl}/first`,
        method: "GET",
        interval: 1,
        retryInterval: 1,
        maxretries: 0,
        retryOnlyOnStatusCodeFailure: false,
        notificationIDList: {},
        ignoreTls: false,
        upsideDown: false,
        expiryNotification: false,
        domainExpiryNotification: false,
        maxredirects: 2,
        accepted_statuscodes: ["200-299"],
        saveResponse: false,
        saveErrorResponse: true,
        responseMaxLength: 1024,
        proxyId: null,
        authMethod: null,
        httpBodyEncoding: "json",
        kafkaProducerBrokers: [],
        kafkaProducerSaslOptions: { mechanism: "None" },
        rabbitmqNodes: [],
        conditions: [],
        cacheBust: false,
        timeout: 1,
        ...overrides,
    };
}

function heartbeatFor(monitorID: Json, status: number) {
    return ([heartbeat]: Array<Json>) => {
        const { monitorID: id, status: found } = record(heartbeat);
        return id === monitorID && found === status;
    };
}

beforeAll(async () => {
    if (standaloneBinary) {
        if (!binaryPath) {
            throw new Error("IGLO_MONITOR_STANDALONE_BINARY requires IGLO_MONITOR_BINARY");
        }
        standaloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-standalone-"));
        standaloneBinaryPath = path.join(standaloneDir, "iglo.monitor");
        fs.copyFileSync(binaryPath, standaloneBinaryPath);
        fs.chmodSync(standaloneBinaryPath, 0o755);
        expect(fs.readdirSync(standaloneDir)).toEqual(["iglo.monitor"]);
    }
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-monitor-lifecycle-"));
    fs.mkdirSync(path.join(dataDir, "bin"));
    // The server would use the Chromium of the host instead of a broken link.
    fs.accessSync(chromium.executablePath(), fs.constants.X_OK);
    fs.symlinkSync(chromium.executablePath(), path.join(dataDir, "bin", browserExecutable));
    await listen(targetServer);
    targetUrl = `http://127.0.0.1:${portOf(targetServer)}`;
    await listen(proxyServer);
    await listen(envProxyServer);
    envProxyUrl = `http://127.0.0.1:${portOf(envProxyServer)}`;
    await startApp();
    await login({ setup: true });
}, 40_000);

afterAll(async () => {
    await stopApp();
    await Promise.all([closeServer(targetServer), closeServer(proxyServer), closeServer(envProxyServer)]);
    if (dataDir) {
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
    if (standaloneDir) {
        fs.rmSync(standaloneDir, { recursive: true, force: true });
    }
    expect(
        Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].map((name) => [name, process.env[name]]))
    ).toEqual(parentProxyEnv);
}, 40_000);

describe("monitor lifecycle over the production WebSocket transport", () => {
    test("real-browser monitor responses preserve the configured screenshot delay", async () => {
        const created = await realtime.request(
            "add",
            monitorPayload({
                type: "real-browser",
                active: false,
                interval: 2,
                screenshot_delay: 250,
            })
        );
        expect(created.ok).toBe(true);
        try {
            const response = await realtime.request("getMonitor", created.monitorID);
            expect(response.ok).toBe(true);
            expect(record(response.monitor).screenshot_delay).toBe(250);
        } finally {
            await realtime.request("deleteMonitor", created.monitorID, false);
        }
    });

    test("real-browser monitor edits persist a changed screenshot delay", async () => {
        const created = await realtime.request(
            "add",
            monitorPayload({
                type: "real-browser",
                active: false,
                interval: 2,
                screenshot_delay: 250,
            })
        );
        expect(created.ok).toBe(true);
        try {
            const response = await realtime.request("getMonitor", created.monitorID);
            expect(response.ok).toBe(true);
            const edited = await realtime.request("editMonitor", {
                ...record(response.monitor),
                screenshot_delay: 500,
            });
            expect(edited.ok).toBe(true);
            expect(queryScreenshotDelay(created.monitorID)).toBe(500);

            const current = await realtime.request("getMonitor", created.monitorID);
            const rejected = await realtime.request("editMonitor", {
                ...record(current.monitor),
                screenshot_delay: 1000,
            });
            expect(rejected.ok).toBe(false);
            expect(rejected.msg).toBe("Screenshot delay must be less than 1000ms (0.5 × interval)");
            expect(queryScreenshotDelay(created.monitorID)).toBe(500);
        } finally {
            await realtime.request("deleteMonitor", created.monitorID, false);
        }
    });

    test("add and edit normalize numeric strings and reject invalid timeouts without partial writes", async () => {
        const timeoutError = `Timeout must be 0 or a finite number between 0.1 and ${MAX_INTERVAL_SECOND} seconds`;
        const countBefore = countMonitors();
        const invalidValues = ["", "   ", "bogus", -1, 0.001, MAX_INTERVAL_SECOND + 1, null];
        const invalidAdds: Array<Fields> = [];

        for (const timeout of invalidValues) {
            invalidAdds.push(await realtime.request("add", monitorPayload({ active: false, timeout })));
        }
        const missingTimeoutPayload = monitorPayload({ active: false });
        delete missingTimeoutPayload.timeout;
        invalidAdds.push(await realtime.request("add", missingTimeoutPayload));

        for (const result of invalidAdds) {
            if (result.ok) {
                await realtime.request("deleteMonitor", result.monitorID, false);
            }
        }

        expect(invalidAdds.every((result) => !result.ok)).toBe(true);
        expect(invalidAdds.map((result) => result.msg)).toEqual(invalidAdds.map(() => timeoutError));
        expect(countMonitors()).toBe(countBefore);

        const created = await realtime.request(
            "add",
            monitorPayload({
                active: false,
                interval: "60",
                retryInterval: "20",
                maxretries: "2",
                timeout: "0.25",
                port: "8080",
            })
        );
        expect(created.ok).toBe(true);
        const monitorID = created.monitorID;
        expect(queryMonitorStorage(monitorID)).toEqual({
            timeout: 0.25,
            timeout_type: "real",
            interval: 60,
            interval_type: "integer",
            retry_interval: 20,
            retry_interval_type: "integer",
            maxretries: 2,
            maxretries_type: "integer",
            maxredirects: 2,
            maxredirects_type: "integer",
            port: 8080,
            port_type: "integer",
        });

        const before = await monitorOf(monitorID);
        const invalidEdits: Array<Fields> = [];
        for (const timeout of invalidValues) {
            const result = await realtime.request("editMonitor", { ...before, timeout });
            invalidEdits.push(result);
            if (result.ok) {
                await realtime.request("editMonitor", { ...before, timeout: "0.25" });
            }
        }
        const missingEdit = { ...before };
        delete missingEdit.timeout;
        expect((await realtime.request("editMonitor", missingEdit)).ok).toBe(true);

        expect(invalidEdits.every((result) => !result.ok)).toBe(true);
        expect(invalidEdits.map((result) => result.msg)).toEqual(invalidEdits.map(() => timeoutError));
        expect(await monitorOf(monitorID)).toMatchObject({
            interval: 60,
            retryInterval: 20,
            maxretries: 2,
            timeout: 0.25,
            port: 8080,
        });
        expect(queryMonitorStorage(monitorID)).toMatchObject({ timeout: 0.25, timeout_type: "real" });

        expect((await realtime.request("editMonitor", { ...before, timeout: "0" })).ok).toBe(true);
        expect(queryMonitorStorage(monitorID)).toMatchObject({ timeout: 0, timeout_type: "real" });
        expect((await realtime.request("deleteMonitor", monitorID, false)).ok).toBe(true);
        expect(countMonitors()).toBe(countBefore);
    }, 30_000);

    test("add and edit reject excessive retries and redirects atomically", async () => {
        const countBefore = countMonitors();
        const invalidValues = [101, 1000, Number.MAX_SAFE_INTEGER];
        const cases = [
            ["maxretries", "Retries must be an integer between 0 and 100"],
            ["maxredirects", "Max redirects must be an integer between 0 and 100"],
        ];

        for (const [field, message] of cases) {
            for (const value of invalidValues) {
                const result = await realtime.request("add", monitorPayload({ active: false, [field]: value }));
                expect(result.ok, `${field}=${value}`).toBe(false);
                expect(result.msg).toBe(message);
            }
        }
        expect(countMonitors()).toBe(countBefore);

        const created = await realtime.request(
            "add",
            monitorPayload({ active: false, maxretries: "100", maxredirects: "100" })
        );
        expect(created.ok).toBe(true);
        const monitorID = created.monitorID;
        expect(queryMonitorStorage(monitorID)).toMatchObject({
            maxretries: 100,
            maxretries_type: "integer",
            maxredirects: 100,
            maxredirects_type: "integer",
        });

        const before = await monitorOf(monitorID);
        for (const [field, message] of cases) {
            for (const value of invalidValues) {
                const result = await realtime.request("editMonitor", { ...before, [field]: value });
                expect(result.ok, `${field}=${value}`).toBe(false);
                expect(result.msg).toBe(message);
            }
        }
        expect(await monitorOf(monitorID)).toMatchObject({
            maxretries: 100,
            maxredirects: 100,
        });
        expect(queryMonitorStorage(monitorID)).toMatchObject({ maxretries: 100, maxredirects: 100 });
        expect((await realtime.request("deleteMonitor", monitorID, false)).ok).toBe(true);
        expect(countMonitors()).toBe(countBefore);
    }, 30_000);

    test("legacy malformed timeout still bounds a PostgreSQL check and monitor stop", async () => {
        const fixture = await createHangingTcpServer();
        let monitorID;
        let pause: ReturnType<typeof realtime.request> | undefined;
        try {
            const created = await realtime.request(
                "add",
                monitorPayload({
                    type: "postgres",
                    active: false,
                    interval: 1,
                    timeout: 1,
                    databaseConnectionString: `postgresql://user:pass@127.0.0.1:${fixture.port}/db`,
                    databaseQuery: "SELECT 1",
                })
            );
            expect(created.ok).toBe(true);
            monitorID = created.monitorID;

            await stopApp();
            updateMonitorStorage(monitorID, { timeout: "bogus", active: 1 });
            expect(queryMonitorStorage(monitorID)).toMatchObject({ timeout: "bogus", timeout_type: "text" });
            await startApp();
            await login();
            await withTimeout(fixture.requestArrived, 5000, "legacy PostgreSQL monitor did not connect");

            const started = performance.now();
            pause = realtime.request("pauseMonitor", monitorID);
            const stoppedByDeadline = await Promise.race([pause.then(() => true), Bun.sleep(1500).then(() => false)]);
            if (!stoppedByDeadline) {
                fixture.destroySockets();
            }
            const paused = await pause;

            expect(stoppedByDeadline).toBe(true);
            expect(performance.now() - started).toBeLessThan(1500);
            expect(paused.ok).toBe(true);
            expect(queryMonitorStorage(monitorID)).toMatchObject({ timeout: "bogus", timeout_type: "text" });
        } finally {
            fixture.destroySockets();
            await pause?.catch(() => {});
            if (!appRuns()) {
                await startApp();
                await login();
            }
            if (monitorID) {
                await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
            }
            await fixture.close();
        }
    }, 20_000);

    test("legacy excessive SNMP retries stay bounded across restart and pause", async () => {
        const fixture = await createHangingUdpServer();
        let monitorID;
        try {
            const created = await realtime.request(
                "add",
                monitorPayload({
                    type: "snmp",
                    active: false,
                    hostname: "127.0.0.1",
                    port: fixture.port,
                    timeout: 0.1,
                    maxretries: 100,
                    radiusPassword: "public",
                    snmpVersion: "2c",
                    snmpOid: "1.3.6.1.2.1.1.1.0",
                    jsonPath: "$",
                    jsonPathOperator: "!=",
                    expectedValue: "",
                })
            );
            expect(created.ok).toBe(true);
            monitorID = created.monitorID;

            await stopApp();
            updateMonitorStorage(monitorID, { maxretries: 1000, active: 1 });
            await startApp();
            await login();
            await withTimeout(fixture.requestArrived, 15_000, "legacy SNMP monitor did not send a request");

            // The pause waits for the check, which has one deadline of 0.1 s for all its retries.
            expect((await realtime.request("pauseMonitor", monitorID)).ok).toBe(true);
            expect(queryMonitorStorage(monitorID)).toMatchObject({ maxretries: 1000, maxretries_type: "integer" });
            const requestsAfterPause = [...fixture.requests];
            await Bun.sleep(200);
            expect(fixture.requests).toEqual(requestsAfterPause);
            // Every check has its own request ID, so a repeated packet is a retry.
            expect(new Set(requestsAfterPause).size).toBe(requestsAfterPause.length);
        } finally {
            if (!appRuns()) {
                await startApp();
                await login();
            }
            if (monitorID) {
                await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
            }
            await fixture.close();
        }
    }, 60_000);

    test("pause stops the monitor at once, without waiting for the running check, and drops its result", async () => {
        const fixture = await createHangingUdpServer();
        const eventMark = realtime.mark();
        let monitorID: Json;
        try {
            const created = await realtime.request(
                "add",
                monitorPayload({
                    type: "snmp",
                    hostname: "127.0.0.1",
                    port: fixture.port,
                    interval: 60,
                    timeout: 40,
                    radiusPassword: "public",
                    snmpVersion: "2c",
                    snmpOid: "1.3.6.1.2.1.1.1.0",
                    jsonPath: "$",
                    jsonPathOperator: "!=",
                    expectedValue: "",
                })
            );
            expect(created.ok).toBe(true);
            monitorID = created.monitorID;
            await withTimeout(fixture.requestArrived, 15_000, "SNMP monitor did not send a request");

            // Answered while the target still says nothing.
            expect((await realtime.request("pauseMonitor", monitorID)).ok).toBe(true);
            expect((await monitorOf(monitorID)).active).toBe(false);
            await fixture.answerSnmp();

            await realtime.request("getMonitor", monitorID);
            const heartbeats = realtime.events
                .slice(eventMark)
                .filter(({ event, args }) => event === "heartbeat" && record(args[0]).monitorID === monitorID);
            expect(heartbeats).toEqual([]);
        } finally {
            if (monitorID) {
                await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
            }
            await fixture.close();
        }
    }, 60_000);

    test("delete ends an in-flight check and prevents stale writes", async () => {
        const barrier = armTargetBarrier();
        const logMark = appLogs.length;
        const eventMark = realtime.mark();
        const proxy = await realtime.request(
            "addProxy",
            { protocol: "http", host: "127.0.0.1", port: portOf(proxyServer), auth: false, active: true },
            null
        );
        const created = await realtime.request(
            "add",
            monitorPayload({ url: `${targetUrl}/barrier`, proxyId: proxy.id, timeout: 0 })
        );
        let deletion;
        let deleted;
        try {
            expect(created.ok).toBe(true);
            await withTimeout(barrier.arrived, 5000, "barrier heartbeat did not start");

            // While the target still holds its answer.
            deletion = realtime.request("deleteMonitor", created.monitorID, false);
            deleted = await withTimeout(deletion, 2500, "delete waited for the running check");
        } finally {
            barrier.release();
        }

        expect(deleted.ok).toBe(true);
        expect((await realtime.request("getMonitor", created.monitorID)).ok).toBe(false);
        expect(
            realtime.events
                .slice(eventMark)
                .some((item) => item.event === "heartbeat" && record(item.args[0]).monitorID === created.monitorID)
        ).toBe(false);
        expect(appLogs.slice(logMark).join("")).not.toMatch(
            /SQLITE_CONSTRAINT_FOREIGNKEY|FOREIGN KEY constraint failed/
        );
        targetBarrier = null;
    }, 15_000);

    test("create, heartbeat, edit, HTTP contracts, pause/resume, reload, and delete", async () => {
        const proxy = await realtime.request(
            "addProxy",
            { protocol: "http", host: "127.0.0.1", port: portOf(proxyServer), auth: false, active: true },
            null
        );
        expect(proxy.ok).toBe(true);

        let payload = monitorPayload({ proxyId: proxy.id });
        const created = await realtime.request("add", payload);
        expect(created.ok).toBe(true);
        const monitorID = created.monitorID;
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1));
        expect(proxyRequests.some(({ url }) => url.endsWith("/first"))).toBe(true);
        expect(envProxyRequests.some((url) => url?.endsWith("/first"))).toBe(false);

        const loaded = await realtime.request("getMonitor", monitorID);
        expect(loaded.ok).toBe(true);
        expect(record(loaded.monitor).url).toBe(`${targetUrl}/first`);

        let mark = realtime.mark();
        payload = {
            ...record(loaded.monitor),
            url: `${targetUrl}/edited`,
            method: "POST",
            body: '{"version":"edited"}',
            headers: '{"X-Lifecycle":"edited"}',
            authMethod: "basic",
            basic_auth_user: "user",
            basic_auth_pass: "pass",
            httpBodyEncoding: "json",
        };
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), mark);
        expect(targetRequests.at(-1)).toMatchObject({
            url: "/edited",
            method: "POST",
            body: '{"version":"edited"}',
            authorization: "Basic dXNlcjpwYXNz",
            contentType: "application/json",
            lifecycleHeader: "edited",
        });

        mark = realtime.mark();
        payload = {
            ...(await monitorOf(monitorID)),
            type: "keyword",
            url: `${targetUrl}/keyword`,
            method: "GET",
            body: null,
            headers: null,
            authMethod: null,
            keyword: "lifecycle-keyword",
        };
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), mark);

        mark = realtime.mark();
        payload.keyword = "missing-keyword";
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 0), mark);

        mark = realtime.mark();
        payload = {
            ...(await monitorOf(monitorID)),
            type: "json-query",
            url: `${targetUrl}/json`,
            jsonPath: "service.status",
            jsonPathOperator: "==",
            expectedValue: "green",
        };
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), mark);

        mark = realtime.mark();
        payload.expectedValue = "red";
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 0), mark);

        mark = realtime.mark();
        payload = {
            ...(await monitorOf(monitorID)),
            type: "http",
            url: `${targetUrl}/status`,
            accepted_statuscodes: ["418"],
        };
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), mark);

        mark = realtime.mark();
        payload.accepted_statuscodes = ["200-299"];
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 0), mark);

        mark = realtime.mark();
        payload = {
            ...(await monitorOf(monitorID)),
            type: "http",
            url: `${targetUrl}/edited`,
            method: "POST",
            body: '{"version":"edited"}',
            headers: '{"X-Lifecycle":"edited"}',
            authMethod: "basic",
            basic_auth_user: "user",
            basic_auth_pass: "pass",
            accepted_statuscodes: ["200-299"],
        };
        expect((await realtime.request("editMonitor", payload)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), mark);

        mark = realtime.mark();
        expect((await realtime.request("pauseMonitor", monitorID)).ok).toBe(true);
        await Bun.sleep(1300);
        expect(
            realtime.events
                .slice(mark)
                .some((item) => item.event === "heartbeat" && record(item.args[0]).monitorID === monitorID)
        ).toBe(false);

        mark = realtime.mark();
        expect((await realtime.request("resumeMonitor", monitorID)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), mark);

        for (let restart = 0; restart < 3; restart++) {
            const requestsBeforeReload = {
                assigned: proxyRequests.length,
                env: envProxyRequests.length,
                target: targetRequests.length,
            };
            await stopApp();
            await startApp();
            await login();
            await withTimeout(
                (async () => {
                    while (proxyRequests.length === requestsBeforeReload.assigned) {
                        await Bun.sleep(25);
                    }
                })(),
                5000,
                `active monitor did not resume after reload ${restart + 1}`
            );
            expect(proxyRequests.length).toBeGreaterThan(requestsBeforeReload.assigned);
            expect(envProxyRequests.length).toBe(requestsBeforeReload.env);
            expect(targetRequests.length).toBeGreaterThan(requestsBeforeReload.target);
            expect(proxyRequests.at(-1)?.url.endsWith("/edited")).toBe(true);
        }
        const persisted = await realtime.request("getMonitor", monitorID);
        expect(persisted.ok).toBe(true);
        expect(persisted.monitor).toMatchObject({
            active: true,
            url: `${targetUrl}/edited`,
            method: "POST",
            proxyId: proxy.id,
        });
        const beats = await realtime.request("getMonitorBeats", monitorID, 1);
        expect(beats.ok).toBe(true);
        expect(list(beats.data).some((beat) => record(beat).status === 1)).toBe(true);

        expect((await realtime.request("deleteMonitor", monitorID, false)).ok).toBe(true);
        const requestsAfterDelete = targetRequests.length;
        await Bun.sleep(1300);
        expect(targetRequests.length).toBe(requestsAfterDelete);
        expect((await realtime.request("getMonitor", monitorID)).ok).toBe(false);
    }, 60_000);

    test("proxy saves validate endpoints and authentication without mutating rejected updates", async () => {
        const validCases = [
            ["http", "proxy.example"],
            ["https", "127.0.0.1"],
            ["socks", "::1"],
            ["socks5", "[2001:db8::1]"],
            ["socks5h", "localhost"],
            ["socks4", "proxy.internal"],
        ];
        const validIDs = [];
        for (const [protocol, host] of validCases) {
            const response = await realtime.request(
                "addProxy",
                { protocol, host, port: 1080, auth: false, active: true, default: false },
                null
            );
            expect(response.ok).toBe(true);
            validIDs.push(response.id);
        }

        let proxyList = await reconnectAndGetProxyList();
        expect(proxyIn(proxyList, validIDs[2]).host).toBe("::1");
        expect(proxyIn(proxyList, validIDs[3]).host).toBe("2001:db8::1");

        for (const protocol of [null, "HTTP", "ftp"]) {
            const response = await realtime.request(
                "addProxy",
                { protocol, host: "proxy.example", port: 8080, auth: false, active: true },
                null
            );
            expect(response.ok).toBe(false);
            expect(response.msg).toMatch(/unsupported proxy protocol/i);
        }

        for (const host of [
            "",
            " proxy.example",
            "proxy.example ",
            "proxy host",
            "http://proxy.example",
            "proxy.example/path",
            "user@proxy.example",
            "proxy.example:8080",
            "bad:host",
            "bad..host",
            "[not-ipv6]",
        ]) {
            const response = await realtime.request(
                "addProxy",
                { protocol: "http", host, port: 8080, auth: false, active: true },
                null
            );
            expect(response.ok).toBe(false);
            expect(response.msg).toMatch(/proxy host/i);
        }

        for (const port of [null, "8080", 0, -1, 1.5, 65_536]) {
            const response = await realtime.request(
                "addProxy",
                { protocol: "http", host: "proxy.example", port, auth: false, active: true },
                null
            );
            expect(response.ok).toBe(false);
            expect(response.msg).toMatch(/proxy port/i);
        }

        for (const [username, password] of [
            ["", "secret"],
            ["user", ""],
            [null, "secret"],
            ["user", null],
        ]) {
            const response = await realtime.request(
                "addProxy",
                { protocol: "http", host: "proxy.example", port: 8080, auth: true, username, password, active: true },
                null
            );
            expect(response.ok).toBe(false);
            expect(response.msg).toMatch(/username and password/i);
        }

        const inactive = await realtime.request(
            "addProxy",
            {
                protocol: "http",
                host: "inactive.example",
                port: 8080,
                auth: false,
                username: "stale-user",
                password: "stale-password",
                active: false,
            },
            null
        );
        expect(inactive.ok).toBe(true);
        proxyList = await reconnectAndGetProxyList();
        expect(proxyIn(proxyList, inactive.id)).toMatchObject({
            active: 0,
            username: null,
            password: null,
        });

        const authenticated = await realtime.request(
            "addProxy",
            {
                protocol: "http",
                host: "auth.example",
                port: 8080,
                auth: true,
                username: "u%@:/żółw",
                password: "p%@:/密碼",
                active: true,
            },
            null
        );
        expect(authenticated.ok).toBe(true);
        proxyList = await reconnectAndGetProxyList();
        expect(proxyIn(proxyList, authenticated.id)).toMatchObject({
            username: "u%@:/żółw",
            password: "p%@:/密碼",
        });

        const unchanged = await realtime.request(
            "addProxy",
            { protocol: "http", host: "unchanged.example", port: 8080, auth: false, active: true },
            null
        );
        expect(unchanged.ok).toBe(true);
        const rejectedUpdate = await realtime.request(
            "addProxy",
            { protocol: "http", host: "http://mutated.example", port: 3128, auth: false, active: false },
            unchanged.id
        );
        expect(rejectedUpdate.ok).toBe(false);
        proxyList = await reconnectAndGetProxyList();
        expect(proxyIn(proxyList, unchanged.id)).toMatchObject({
            host: "unchanged.example",
            port: 8080,
            active: 1,
        });

        const deactivated = await realtime.request(
            "addProxy",
            { protocol: "http", host: "deactivated.example", port: 3128, auth: false, active: false },
            unchanged.id
        );
        expect(deactivated.ok).toBe(true);
        proxyList = await reconnectAndGetProxyList();
        expect(proxyIn(proxyList, unchanged.id)).toMatchObject({
            host: "deactivated.example",
            port: 3128,
            active: 0,
        });
    }, 30_000);

    test("HTTP monitor saves reject non-HTTP URLs and allow a legacy monitor to be corrected", async () => {
        const invalidUrl = "FiLe:///fixture";
        for (const [type, url] of [
            ["http", invalidUrl],
            ["keyword", "DaTa:text/plain,fixture"],
            ["json-query", "S3://fixture/object"],
        ]) {
            expect(await realtime.request("add", monitorPayload({ type, url, active: false }))).toMatchObject({
                ok: false,
                msg: "Monitor URL must use HTTP or HTTPS",
            });
        }
        expect(
            await realtime.request(
                "add",
                monitorPayload({ type: "rabbitmq", rabbitmqNodes: [invalidUrl], active: false })
            )
        ).toMatchObject({ ok: false, msg: "RabbitMQ node URLs must use HTTP or HTTPS" });
        const redis = await realtime.request(
            "add",
            monitorPayload({ type: "redis", databaseConnectionString: "redis://127.0.0.1:6379", active: false })
        );
        expect(redis.ok).toBe(true);
        expect((await realtime.request("deleteMonitor", redis.monitorID, false)).ok).toBe(true);

        const proxy = await realtime.request(
            "addProxy",
            {
                protocol: "http",
                host: "127.0.0.1",
                port: portOf(proxyServer),
                auth: false,
                active: true,
            },
            null
        );
        expect(proxy.ok).toBe(true);
        const created = await realtime.request("add", monitorPayload({ proxyId: proxy.id, active: false }));
        expect(created.ok).toBe(true);
        const id = created.monitorID;
        const before = await monitorOf(id);
        expect(await realtime.request("editMonitor", { ...before, url: invalidUrl })).toMatchObject({
            ok: false,
            msg: "Monitor URL must use HTTP or HTTPS",
        });
        expect((await monitorOf(id)).url).toBe(before.url);

        updateMonitorStorage(id, { url: invalidUrl });
        const mark = realtime.mark();
        expect((await realtime.request("resumeMonitor", id)).ok).toBe(true);
        const [heartbeat] = await realtime.waitFor("heartbeat", heartbeatFor(id, 0), mark);
        expect(record(heartbeat).msg).toBe("Request URL must use HTTP or HTTPS");
        const legacy = await monitorOf(id);
        expect(legacy.url).toBe(invalidUrl);
        expect((await realtime.request("pauseMonitor", id)).ok).toBe(true);
        expect(await realtime.request("editMonitor", { ...legacy, url: before.url })).toMatchObject({ ok: true });
        expect((await monitorOf(id)).url).toBe(before.url);
        const recoveryMark = realtime.mark();
        expect((await realtime.request("resumeMonitor", id)).ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(id, 1), recoveryMark);
        expect((await realtime.request("deleteMonitor", id, false)).ok).toBe(true);
    }, 30_000);

    test("core HTTP monitor saves reject unavailable proxies before persistence", async () => {
        const activeHttp = await realtime.request(
            "addProxy",
            { protocol: "http", host: "127.0.0.1", port: portOf(proxyServer), auth: false, active: true },
            null
        );
        const inactiveHttp = await realtime.request(
            "addProxy",
            { protocol: "http", host: "127.0.0.1", port: portOf(proxyServer), auth: false, active: false },
            null
        );
        const socks = await realtime.request(
            "addProxy",
            {
                protocol: "socks5h",
                host: "127.0.0.1",
                port: 1080,
                auth: true,
                username: "socks-user%@:/żółw",
                password: "socks-password%@:/密碼",
                active: true,
            },
            null
        );
        const httpsProxy = await realtime.request(
            "addProxy",
            { protocol: "https", host: "127.0.0.1", port: 8443, auth: false, active: true },
            null
        );
        for (const response of [activeHttp, inactiveHttp, socks, httpsProxy]) {
            expect(response.ok).toBe(true);
        }
        const foreignProxyID = insertForeignProxy(portOf(proxyServer));
        const missingProxyID = 2_147_483_646;
        const networkBefore = [proxyRequests.length, envProxyRequests.length, targetRequests.length];

        for (const type of ["http", "keyword", "json-query"]) {
            for (const { proxyId, message } of [
                { proxyId: missingProxyID, message: /proxy.*unavailable/i },
                { proxyId: foreignProxyID, message: /proxy.*unavailable/i },
                { proxyId: inactiveHttp.id, message: /proxy.*inactive/i },
                { proxyId: socks.id, message: /SOCKS.*not supported/i },
            ]) {
                const response = await realtime.request("add", monitorPayload({ type, proxyId, active: false }));
                expect(response.ok).toBe(false);
                expect(response.msg).toMatch(message);
            }
            const tlsResponse = await realtime.request(
                "add",
                monitorPayload({ type, proxyId: httpsProxy.id, ignoreTls: true, active: false })
            );
            expect(tlsResponse.ok).toBe(false);
            expect(tlsResponse.msg).toMatch(/ignore TLS.*HTTPS proxy.*not supported/i);
        }

        const created = await realtime.request("add", monitorPayload({ proxyId: activeHttp.id, active: false }));
        expect(created.ok).toBe(true);
        const before = await monitorOf(created.monitorID);
        const edits: Array<[type: string, proxyId: Json, ignoreTls: boolean, message: RegExp]> = [
            ["http", missingProxyID, false, /proxy.*unavailable/i],
            ["keyword", foreignProxyID, false, /proxy.*unavailable/i],
            ["json-query", inactiveHttp.id, false, /proxy.*inactive/i],
            ["http", socks.id, false, /SOCKS.*not supported/i],
            ["http", httpsProxy.id, true, /ignore TLS.*HTTPS proxy.*not supported/i],
        ];
        for (const [type, proxyId, ignoreTls, message] of edits) {
            const response = await realtime.request("editMonitor", {
                ...before,
                type,
                proxyId,
                ignoreTls,
            });
            expect(response.ok).toBe(false);
            expect(response.msg).toMatch(message);
            expect(await monitorOf(created.monitorID)).toMatchObject({
                type: before.type,
                proxyId: before.proxyId,
                ignoreTls: before.ignoreTls,
                url: before.url,
            });
        }
        expect([proxyRequests.length, envProxyRequests.length, targetRequests.length]).toEqual(networkBefore);
        expect((await realtime.request("deleteMonitor", created.monitorID, false)).ok).toBe(true);
    }, 30_000);

    test("invalid existing assignments stay stored and fail redacted without direct fallback", async () => {
        const activeHttp = await realtime.request(
            "addProxy",
            { protocol: "http", host: "127.0.0.1", port: portOf(proxyServer), auth: false, active: true },
            null
        );
        const inactiveHttp = await realtime.request(
            "addProxy",
            { protocol: "http", host: "127.0.0.1", port: portOf(proxyServer), auth: false, active: false },
            null
        );
        const socks = await realtime.request(
            "addProxy",
            {
                protocol: "socks5h",
                host: "127.0.0.1",
                port: 1080,
                auth: true,
                username: "socks-user%@:/żółw",
                password: "socks-password%@:/密碼",
                active: true,
            },
            null
        );
        const httpsProxy = await realtime.request(
            "addProxy",
            { protocol: "https", host: "127.0.0.1", port: 8443, auth: false, active: true },
            null
        );
        for (const response of [activeHttp, inactiveHttp, socks, httpsProxy]) {
            expect(response.ok).toBe(true);
        }
        const foreignProxyID = insertForeignProxy(portOf(proxyServer));
        const missingProxyID = 2_147_483_645;
        const created = await realtime.request("add", monitorPayload({ proxyId: activeHttp.id }));
        expect(created.ok).toBe(true);
        await realtime.waitFor("heartbeat", heartbeatFor(created.monitorID, 1));
        await stopApp();

        const cases: Array<[proxyID: number, ignoreTls: boolean, message: RegExp]> = [
            [number(socks.id), false, /SOCKS.*not supported/i],
            [number(inactiveHttp.id), false, /proxy.*inactive/i],
            [missingProxyID, false, /proxy.*unavailable/i],
            [foreignProxyID, false, /proxy.*unavailable/i],
            [number(httpsProxy.id), true, /ignore TLS.*HTTPS proxy.*not supported/i],
        ];
        for (const [proxyID, ignoreTls, message] of cases) {
            updateMonitorAssignment(created.monitorID, proxyID, { ignoreTls });
            const before = {
                assigned: proxyRequests.length,
                env: envProxyRequests.length,
                target: targetRequests.length,
                logs: appLogs.length,
            };
            await startApp();
            await login();
            const [heartbeat] = await realtime.waitFor("heartbeat", heartbeatFor(created.monitorID, 0));
            expect(record(heartbeat).msg).toMatch(message);
            expect((await monitorOf(created.monitorID)).proxyId).toBe(proxyID);
            expect(proxyRequests.length).toBe(before.assigned);
            expect(envProxyRequests.length).toBe(before.env);
            expect(targetRequests.length).toBe(before.target);
            await Bun.sleep(50);
            const phaseLogs = appLogs.slice(before.logs).join("");
            expect(phaseLogs).toMatch(message);
            for (const secret of [
                "socks-user%@:/żółw",
                "socks-password%@:/密碼",
                encodeURIComponent("socks-password%@:/密碼"),
                "foreign-user%@:/żółw",
                "foreign-password%@:/密碼",
                Buffer.from("foreign-user%@:/żółw:foreign-password%@:/密碼").toString("base64"),
            ]) {
                expect(phaseLogs).not.toContain(secret);
            }
            await stopApp();
        }

        updateMonitorAssignment(created.monitorID, null);
        await startApp();
        await login();
        expect((await realtime.request("deleteMonitor", created.monitorID, false)).ok).toBe(true);
        const allLogs = appLogs.join("");
        expect(allLogs).toContain("Fetch Options prepared (proxy: true)");
        for (const basicValue of [
            `Basic ${Buffer.from("socks-user%@:/żółw:socks-password%@:/密碼").toString("base64")}`,
            `Basic ${Buffer.from("foreign-user%@:/żółw:foreign-password%@:/密碼").toString("base64")}`,
        ]) {
            expect(allLogs).not.toContain(basicValue);
        }
    }, 60_000);

    test.skipIf(process.platform === "win32")(
        standaloneBinary
            ? "copied standalone binary completes a real-browser monitor without node_modules"
            : "real-browser monitor completes screenshots, cancels navigation, relaunches, and cleans Chromium",
        async () => {
            const settings = await realtime.request("getSettings");
            expect(settings.ok).toBe(true);
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(settings.data), chromeExecutable: browserExecutable },
                        credentials.password
                    )
                ).ok
            ).toBe(true);
            const chromeTest = await realtime.request("testChrome", browserExecutable);
            expect(chromeTest.ok, JSON.stringify(chromeTest)).toBe(true);

            let monitorID;
            let barrier: ReturnType<typeof armTargetBarrier> | null = null;
            try {
                const mark = realtime.mark();
                const created = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Compiled real-browser lifecycle",
                        interval: 2,
                        timeout: 5,
                        screenshot_delay: 100,
                        remote_browser: null,
                    })
                );
                expect(created.ok).toBe(true);
                monitorID = created.monitorID;
                await realtime
                    .waitFor("heartbeat", heartbeatFor(monitorID, 1), mark, 20_000)
                    .catch((error: unknown) => {
                        throw new Error(`${String(error)}\n${appLogs.join("")}`);
                    });

                const configuredBrowserPIDs = descendantProcesses(appPID())
                    .filter((process) => process.command.includes("playwright_chromiumdev_profile"))
                    .map((process) => process.pid);
                expect(configuredBrowserPIDs.length).toBeGreaterThan(0);
                const currentSettings = await realtime.request("getSettings");
                const relaunchedMark = realtime.mark();
                expect(
                    (
                        await realtime.request(
                            "setSettings",
                            { ...record(currentSettings.data), chromeExecutable: null },
                            credentials.password
                        )
                    ).ok
                ).toBe(true);
                expect(processTable().some((process) => configuredBrowserPIDs.includes(process.pid))).toBe(false);
                expect(record((await realtime.request("getSettings")).data).chromeExecutable).toBeNull();
                await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), relaunchedMark, 20_000);
                const autoDetectedBrowserPIDs = descendantProcesses(appPID())
                    .filter((process) => process.command.includes("playwright_chromiumdev_profile"))
                    .map((process) => process.pid);
                expect(autoDetectedBrowserPIDs.length).toBeGreaterThan(0);
                expect(autoDetectedBrowserPIDs.some((pid) => configuredBrowserPIDs.includes(pid))).toBe(false);

                const response = await realtime.request("getMonitor", monitorID);
                expect(response.ok).toBe(true);
                expect(record(response.monitor).screenshot_delay).toBe(100);
                const screenshot = await realtime.request("getMonitorScreenshot", monitorID);
                expect(screenshot.ok).toBe(true);
                expect(screenshot.image).toStartWith("data:image/png;base64,");
                expect(
                    Array.from(Buffer.from(string(string(screenshot.image).split(",")[1]), "base64").subarray(0, 8))
                ).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

                barrier = armTargetBarrier();
                const monitor = await monitorOf(monitorID);
                expect(
                    (
                        await realtime.request("editMonitor", {
                            ...monitor,
                            url: `${targetUrl}/barrier`,
                            screenshot_delay: 0,
                        })
                    ).ok
                ).toBe(true);
                await withTimeout(barrier.arrived, 10_000, "real-browser navigation did not reach the barrier");

                const pauseStarted = performance.now();
                expect(
                    (
                        await withTimeout(
                            realtime.request("pauseMonitor", monitorID),
                            2000,
                            "real-browser pause did not cancel active navigation"
                        )
                    ).ok
                ).toBe(true);
                expect(performance.now() - pauseStarted).toBeLessThan(2000);
                barrier.release();
                barrier = null;
                targetBarrier = null;

                const paused = await monitorOf(monitorID);
                expect(
                    (
                        await realtime.request("editMonitor", {
                            ...paused,
                            url: `${targetUrl}/first`,
                            screenshot_delay: 100,
                            // The next check must not start before the delete, which would close Chromium with it.
                            interval: 3600,
                        })
                    ).ok
                ).toBe(true);
                const resumedMark = realtime.mark();
                expect((await realtime.request("resumeMonitor", monitorID)).ok).toBe(true);
                await realtime.waitFor("heartbeat", heartbeatFor(monitorID, 1), resumedMark, 20_000);

                expect((await realtime.request("deleteMonitor", monitorID, false)).ok).toBe(true);
                monitorID = null;
                const ownedBrowserPIDs = descendantProcesses(appPID())
                    .filter((process) => process.command.includes("playwright_chromiumdev_profile"))
                    .map((process) => process.pid);
                expect(ownedBrowserPIDs.length).toBeGreaterThan(0);

                await stopApp();
                await withTimeout(
                    (async () => {
                        while (processTable().some((process) => ownedBrowserPIDs.includes(process.pid))) {
                            await Bun.sleep(25);
                        }
                    })(),
                    5000,
                    "Chromium processes survived iglo.monitor shutdown"
                );
            } finally {
                barrier?.release();
                targetBarrier = null;
                if (monitorID && appRuns()) {
                    await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
                }
                if (!connection) {
                    await startApp();
                    await login();
                }
            }
        },
        60_000
    );

    test.skipIf(process.platform === "win32")(
        "settings reset retires a pre-handshake browser process tree before replying",
        async () => {
            const { executable, pidFile } = preparePendingBrowserWrapper();

            const settings = await realtime.request("getSettings");
            expect(settings.ok).toBe(true);
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(settings.data), chromeExecutable: executable },
                        credentials.password
                    )
                ).ok
            ).toBe(true);

            let monitorID;
            let processGroup;
            try {
                const created = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Pending browser acquisition",
                        interval: 30,
                        timeout: 30,
                        screenshot_delay: 0,
                        remote_browser: null,
                    })
                );
                expect(created.ok).toBe(true);
                monitorID = created.monitorID;
                const pending = await pendingBrowserProcesses(pidFile);
                processGroup = pending.processGroup;
                const ownedPIDs = pending.pids;
                expect(ownedPIDs.every((pid) => processTable().some((process) => process.pid === pid))).toBe(true);

                const current = await realtime.request("getSettings");
                const reset = await realtime.request(
                    "setSettings",
                    { ...record(current.data), chromeExecutable: null },
                    credentials.password
                );

                expect(reset.ok).toBe(true);
                expect(processTable().some((process) => ownedPIDs.includes(process.pid))).toBe(false);
                expect(processGroupSurvives(processGroup)).toBe(false);
            } finally {
                if (processGroup) {
                    try {
                        process.kill(-processGroup, "SIGKILL");
                    } catch {}
                }
                if (monitorID) {
                    await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
                }
            }
        },
        30_000
    );

    test.skipIf(process.platform === "win32")(
        "Chromium test callback waits for a pre-handshake process tree to retire",
        async () => {
            const { executable, pidFile } = preparePendingBrowserWrapper();
            let processGroup;
            try {
                const testing = realtime.request("testChrome", executable);
                processGroup = (await pendingBrowserProcesses(pidFile)).processGroup;

                const result = await testing;

                expect(result.ok).toBe(false);
                expect(processGroupSurvives(processGroup)).toBe(false);
            } finally {
                if (processGroup) {
                    try {
                        process.kill(-processGroup, "SIGKILL");
                    } catch {}
                }
            }
        },
        15_000
    );

    describe("a remote browser that never answers", () => {
        // Here, so that the time of a restart does not count against the limit of a test.
        beforeAll(() => restartApp("127.0.0.1,localhost"), 40_000);
        afterAll(() => restartApp(""), 40_000);

        test("remote-browser test callback waits for its pending WebSocket to close", async () => {
            let fixture: HangingTcpServer | undefined;
            try {
                fixture = await createHangingTcpServer();
                const testing = realtime.request("testRemoteBrowser", {
                    name: "Pending remote browser",
                    url: `ws://127.0.0.1:${fixture.port}`,
                });
                const opened = await Promise.race([fixture.requestArrived.then(() => true), testing.then(() => false)]);

                const result = await testing;

                expect(opened, JSON.stringify(result)).toBe(true);
                expect(result.ok).toBe(false);
                await withTimeout(fixture.socketClosed, 1000, "remote-browser test left its WebSocket open");
            } finally {
                await fixture?.close();
            }
        }, 15_000);

        test("remote-browser edit and delete callbacks retire their pending WebSockets", async () => {
            let firstFixture: HangingTcpServer | undefined;
            let secondFixture: HangingTcpServer | undefined;
            let monitorID;
            let remoteBrowserID;
            try {
                firstFixture = await createHangingTcpServer();
                secondFixture = await createHangingTcpServer();

                const added = await realtime.request(
                    "addRemoteBrowser",
                    {
                        name: "Pending remote browser",
                        url: `ws://127.0.0.1:${firstFixture.port}`,
                    },
                    null
                );
                expect(added.ok).toBe(true);
                remoteBrowserID = added.id;

                const created = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Pending remote-browser lifecycle",
                        interval: 1,
                        timeout: 30,
                        screenshot_delay: 0,
                        remote_browser: remoteBrowserID,
                    })
                );
                expect(created.ok).toBe(true);
                monitorID = created.monitorID;
                await withTimeout(
                    firstFixture.requestArrived,
                    5000,
                    "remote-browser monitor did not start its first connection"
                );

                const edited = await realtime.request(
                    "addRemoteBrowser",
                    {
                        name: "Updated pending remote browser",
                        url: `ws://127.0.0.1:${secondFixture.port}`,
                    },
                    remoteBrowserID
                );
                expect(edited.ok).toBe(true);
                // The reply and the close arrive on different sockets, so their order here is not fixed.
                await withTimeout(firstFixture.socketClosed, 1000, "remote-browser edit left its WebSocket open");
                await withTimeout(
                    secondFixture.requestArrived,
                    10_000,
                    "remote-browser monitor did not use its edited connection"
                );

                expect(await realtime.request("deleteRemoteBrowser", remoteBrowserID)).toMatchObject({
                    ok: false,
                    msg: expect.stringContaining("Pending remote-browser lifecycle"),
                });
                expect((await realtime.request("pauseMonitor", monitorID)).ok).toBe(true);
                const released = await realtime.request("editMonitor", { id: monitorID, remote_browser: null });
                expect(released.ok).toBe(true);
                expect((await realtime.request("deleteRemoteBrowser", remoteBrowserID)).ok).toBe(true);
                remoteBrowserID = null;
                await withTimeout(secondFixture.socketClosed, 1000, "remote-browser delete left its WebSocket open");
                expect((await monitorOf(monitorID)).remote_browser).toBeNull();
            } finally {
                if (monitorID && appRuns()) {
                    await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
                }
                if (remoteBrowserID && appRuns()) {
                    await realtime.request("deleteRemoteBrowser", remoteBrowserID).catch(() => {});
                }
                await Promise.all([firstFixture?.close(), secondFixture?.close()]);
            }
        }, 30_000);
    });

    test.skipIf(binaryPath !== null || process.platform === "win32")(
        "SQLite restore retires a pre-handshake browser process tree before replying",
        async () => {
            const baseline = await realtime.request("getSettings");
            expect(baseline.ok).toBe(true);
            expect((await fetch(`http://127.0.0.1:${appPort}/_e2e/take-sqlite-snapshot`)).ok).toBe(true);
            const { executable, pidFile } = preparePendingBrowserWrapper();
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(baseline.data), chromeExecutable: executable },
                        credentials.password
                    )
                ).ok
            ).toBe(true);

            let monitorID;
            let processGroup;
            try {
                const created = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Pending browser snapshot restore",
                        interval: 30,
                        timeout: 30,
                        screenshot_delay: 0,
                        remote_browser: null,
                    })
                );
                expect(created.ok).toBe(true);
                monitorID = created.monitorID;
                processGroup = (await pendingBrowserProcesses(pidFile)).processGroup;

                const restored = await fetch(`http://127.0.0.1:${appPort}/_e2e/restore-sqlite-snapshot`);

                expect(restored.ok).toBe(true);
                expect(processGroupSurvives(processGroup)).toBe(false);
                monitorID = null;
                expect(record((await realtime.request("getSettings")).data).chromeExecutable).toBe(
                    record(baseline.data).chromeExecutable
                );
            } finally {
                if (processGroup) {
                    try {
                        process.kill(-processGroup, "SIGKILL");
                    } catch {}
                }
                if (monitorID) {
                    await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
                }
            }
        },
        30_000
    );

    test.skipIf(binaryPath !== null || process.platform === "win32")(
        "SQLite restore rollback retires the old pre-handshake process tree before replying",
        async () => {
            const baseline = await realtime.request("getSettings");
            expect(baseline.ok).toBe(true);
            expect((await fetch(`http://127.0.0.1:${appPort}/_e2e/take-sqlite-snapshot`)).ok).toBe(true);
            const snapshotPath = path.join(dataDir, "kuma.db.e2e-snapshot");
            const malformed = new BunDatabase(snapshotPath, { strict: true });
            malformed.run("DROP TABLE setting");
            malformed.run("CREATE TABLE setting (id INTEGER PRIMARY KEY)");
            malformed.close();
            const { executable, pidFile } = preparePendingBrowserWrapper();
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(baseline.data), chromeExecutable: executable },
                        credentials.password
                    )
                ).ok
            ).toBe(true);

            let monitorID;
            let processGroup;
            try {
                const created = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Pending browser snapshot rollback",
                        interval: 30,
                        timeout: 30,
                        screenshot_delay: 0,
                        remote_browser: null,
                    })
                );
                expect(created.ok).toBe(true);
                monitorID = created.monitorID;
                processGroup = (await pendingBrowserProcesses(pidFile)).processGroup;

                const restored = await fetch(`http://127.0.0.1:${appPort}/_e2e/restore-sqlite-snapshot`);

                expect(restored.status).toBe(500);
                expect(processGroupSurvives(processGroup)).toBe(false);
                expect(record((await realtime.request("getSettings")).data).chromeExecutable).toBe(executable);
            } finally {
                if (processGroup) {
                    try {
                        process.kill(-processGroup, "SIGKILL");
                    } catch {}
                }
                if (monitorID) {
                    await realtime.request("deleteMonitor", monitorID, false).catch(() => {});
                }
                const current = await realtime.request("getSettings").catch(() => null);
                if (current?.ok) {
                    await realtime
                        .request(
                            "setSettings",
                            { ...record(current.data), chromeExecutable: record(baseline.data).chromeExecutable },
                            credentials.password
                        )
                        .catch(() => {});
                }
            }
        },
        30_000
    );

    test.skipIf(binaryPath !== null || process.platform === "win32")(
        "SQLite restore retires an idle real-browser owner before using restored settings",
        async () => {
            if (!appRuns()) {
                await startApp();
                await login();
            }
            const currentSettings = await realtime.request("getSettings");
            expect(currentSettings.ok).toBe(true);
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(currentSettings.data), chromeExecutable: null },
                        credentials.password
                    )
                ).ok
            ).toBe(true);
            expect((await fetch(`http://127.0.0.1:${appPort}/_e2e/take-sqlite-snapshot`)).ok).toBe(true);
            const baselineSettings = await realtime.request("getSettings");
            expect(baselineSettings.ok).toBe(true);
            expect(record(baselineSettings.data).chromeExecutable).toBeNull();
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(baselineSettings.data), chromeExecutable: browserExecutable },
                        credentials.password
                    )
                ).ok
            ).toBe(true);

            let firstMonitorID;
            let secondMonitorID;
            try {
                const firstMark = realtime.mark();
                const first = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Browser owner before SQLite restore",
                        interval: 30,
                        timeout: 5,
                        screenshot_delay: 0,
                        remote_browser: null,
                    })
                );
                expect(first.ok).toBe(true);
                firstMonitorID = first.monitorID;
                await realtime.waitFor("heartbeat", heartbeatFor(firstMonitorID, 1), firstMark, 20_000);
                const oldBrowserPIDs = descendantProcesses(appPID())
                    .filter((process) => process.command.includes("playwright_chromiumdev_profile"))
                    .map((process) => process.pid);
                expect(oldBrowserPIDs.length).toBeGreaterThan(0);

                const snapshotPath = path.join(dataDir, "kuma.db.e2e-snapshot");
                const validSnapshot = fs.readFileSync(snapshotPath);
                const malformed = new BunDatabase(snapshotPath, { strict: true });
                malformed.run("DROP TABLE setting");
                malformed.run("CREATE TABLE setting (id INTEGER PRIMARY KEY)");
                malformed.close();
                const recoveryMark = realtime.mark();
                expect((await fetch(`http://127.0.0.1:${appPort}/_e2e/restore-sqlite-snapshot`)).status).toBe(500);
                expect(processTable().some((process) => oldBrowserPIDs.includes(process.pid))).toBe(false);
                expect(record((await realtime.request("getSettings")).data).chromeExecutable).toBe(browserExecutable);
                await realtime.waitFor("heartbeat", heartbeatFor(firstMonitorID, 1), recoveryMark, 20_000);
                const recoveredBrowserPIDs = descendantProcesses(appPID())
                    .filter((process) => process.command.includes("playwright_chromiumdev_profile"))
                    .map((process) => process.pid);
                expect(recoveredBrowserPIDs.length).toBeGreaterThan(0);
                expect(recoveredBrowserPIDs.some((pid) => oldBrowserPIDs.includes(pid))).toBe(false);
                fs.writeFileSync(snapshotPath, validSnapshot);

                const restored = await fetch(`http://127.0.0.1:${appPort}/_e2e/restore-sqlite-snapshot`);
                expect(restored.ok).toBe(true);
                expect(processTable().some((process) => recoveredBrowserPIDs.includes(process.pid))).toBe(false);
                firstMonitorID = null;
                expect(record((await realtime.request("getSettings")).data).chromeExecutable).toBe(
                    record(baselineSettings.data).chromeExecutable
                );

                expect(
                    (
                        await realtime.request(
                            "setSettings",
                            { ...record(baselineSettings.data), chromeExecutable: browserExecutable },
                            credentials.password
                        )
                    ).ok
                ).toBe(true);
                const secondMark = realtime.mark();
                const second = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Browser owner after SQLite restore",
                        interval: 30,
                        timeout: 5,
                        screenshot_delay: 0,
                        remote_browser: null,
                    })
                );
                expect(second.ok).toBe(true);
                secondMonitorID = second.monitorID;
                await realtime.waitFor("heartbeat", heartbeatFor(secondMonitorID, 1), secondMark, 20_000);
                const newBrowserPIDs = descendantProcesses(appPID())
                    .filter((process) => process.command.includes("playwright_chromiumdev_profile"))
                    .map((process) => process.pid);
                expect(newBrowserPIDs.length).toBeGreaterThan(0);
                expect(newBrowserPIDs.some((pid) => oldBrowserPIDs.includes(pid))).toBe(false);
                expect(newBrowserPIDs.some((pid) => recoveredBrowserPIDs.includes(pid))).toBe(false);
            } finally {
                if (secondMonitorID) {
                    await realtime.request("deleteMonitor", secondMonitorID, false).catch(() => {});
                }
                if (firstMonitorID) {
                    await realtime.request("deleteMonitor", firstMonitorID, false).catch(() => {});
                }
            }
        },
        60_000
    );

    test.skipIf(process.platform === "win32")(
        "SIGTERM retires a pre-handshake browser process tree before iglo.monitor exits",
        async () => {
            const baseline = await realtime.request("getSettings");
            expect(baseline.ok).toBe(true);
            const { executable, pidFile } = preparePendingBrowserWrapper();
            expect(
                (
                    await realtime.request(
                        "setSettings",
                        { ...record(baseline.data), chromeExecutable: executable },
                        credentials.password
                    )
                ).ok
            ).toBe(true);

            let processGroup;
            try {
                const created = await realtime.request(
                    "add",
                    monitorPayload({
                        type: "real-browser",
                        name: "Pending browser shutdown",
                        interval: 30,
                        timeout: 30,
                        screenshot_delay: 0,
                        remote_browser: null,
                    })
                );
                expect(created.ok).toBe(true);
                processGroup = (await pendingBrowserProcesses(pidFile)).processGroup;

                await stopApp();

                expect(processGroupSurvives(processGroup)).toBe(false);
            } finally {
                if (processGroup) {
                    try {
                        process.kill(-processGroup, "SIGKILL");
                    } catch {}
                }
            }
        },
        30_000
    );
});
