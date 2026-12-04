// @ts-nocheck

import { afterEach } from "bun:test";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const projectRoot = path.join(import.meta.dirname, "../../..");
export const binaryPath = process.env.IGLO_MONITOR_BINARY
    ? path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)
    : null;

// Per-file state shared by the helpers and the tests that use them.
export const ctx = { dataDir: null };
let appProcess;
let sockets = [];

export function withTimeout(promise, timeout, message) {
    let timeoutID;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timeoutID = setTimeout(() => reject(new Error(message)), timeout);
        }),
    ]).finally(() => clearTimeout(timeoutID));
}

export function reservePort() {
    const listener = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: { data() {} },
    });
    const port = listener.port;
    listener.stop(true);
    return port;
}

export async function waitForApp(url) {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        if (appProcess.exitCode !== null) {
            throw new Error(`iglo.monitor exited before becoming ready (exit ${appProcess.exitCode})`);
        }
        try {
            if ((await fetch(url)).ok) {
                return;
            }
        } catch {}
        await Bun.sleep(100);
    }
    throw new Error("iglo.monitor did not become ready within 30 seconds");
}

export async function startApp() {
    const port = reservePort();
    const command = binaryPath
        ? [binaryPath, `--port=${port}`, "--host=127.0.0.1", `--data-dir=${ctx.dataDir}`]
        : [process.execPath, "src/server/server.ts", `--port=${port}`, "--host=127.0.0.1", `--data-dir=${ctx.dataDir}`];
    appProcess = Bun.spawn(command, {
        cwd: projectRoot,
        env: {
            ...process.env,
            NODE_ENV: "production",
            IGLO_MONITOR_WS_ORIGIN_CHECK: "bypass",
        },
        stdout: "ignore",
        stderr: "ignore",
    });
    await waitForApp(`http://127.0.0.1:${port}`);
    return port;
}

/**
 * Stops the app. Tests that restart the app use the default graceful SIGTERM.
 * Cleanup passes `{ discard: true }`: the data directory is deleted next, so it
 * kills the process outright instead of waiting for the graceful shutdown.
 */
export async function stopApp({ discard = false } = {}) {
    const processToStop = appProcess;
    for (const socket of sockets.splice(0)) {
        socket.close();
    }
    if (!processToStop) {
        return;
    }
    if (processToStop.exitCode === null && discard) {
        processToStop.kill("SIGKILL");
        await processToStop.exited;
    } else if (processToStop.exitCode === null) {
        processToStop.kill("SIGTERM");
        try {
            await withTimeout(processToStop.exited, 5_000, "iglo.monitor did not stop after SIGTERM");
        } catch {
            processToStop.kill("SIGKILL");
            await processToStop.exited;
        }
    }

    appProcess = null;
}

export async function connectRealtime(port, headers) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, headers ? { headers } : undefined);
    sockets.push(socket);
    const callbacks = new Map();
    let nextID = 1;

    const ready = new Promise((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
        socket.addEventListener("close", () => reject(new Error("WebSocket closed before handlers were ready")), {
            once: true,
        });
        socket.addEventListener("message", (event) => {
            const message = JSON.parse(String(event.data));
            if (message.type === "event" && (message.event === "loginRequired" || message.event === "autoLogin")) {
                resolve();
            } else if ((message.type === "reply" || message.type === "error") && message.id) {
                const callback = callbacks.get(message.id);
                if (callback) {
                    callbacks.delete(message.id);
                    message.type === "error"
                        ? callback.reject(new Error(message.message))
                        : callback.resolve(message.args?.[0]);
                }
            }
        });
    });

    await withTimeout(ready, 10_000, "WebSocket handlers were not ready");

    return {
        socket,
        request(event, ...args) {
            const id = String(nextID++);
            const reply = new Promise((resolve, reject) => callbacks.set(id, { resolve, reject }));
            socket.send(JSON.stringify({ type: "event", event, args, id }));
            return withTimeout(reply, 15_000, `No reply for WebSocket event ${event}`);
        },
    };
}

/**
 * Test-only Argon2id hash with minimal cost, for fixtures written straight into
 * the database. Bun reads the cost from the stored hash, so verifying against
 * it is fast while the server code path stays the production one.
 * @param {string} password Password to hash
 * @returns {Promise<string>} `$argon2id$` hash
 */
export function lowCostPasswordHash(password) {
    return Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 256, timeCost: 1 });
}

export function basic(username, password) {
    return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

export function totp(uri, offset = 0) {
    const encoded = new URL(uri).searchParams.get("secret");
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const character of encoded) {
        bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
    }
    const secret = Buffer.from(bits.match(/.{8}/g).map((byte) => Number.parseInt(byte, 2)));
    const counter = Math.floor(Date.now() / 30_000) + offset;
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
    buffer.writeUInt32BE(counter >>> 0, 4);
    const digest = createHmac("sha1", secret).update(buffer).digest();
    const index = digest[digest.length - 1] & 0x0f;
    return String((digest.readUInt32BE(index) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

export async function metrics(port, authorization, suffix = "") {
    return fetch(`http://127.0.0.1:${port}/metrics${suffix}`, {
        headers: authorization ? { authorization } : {},
    });
}

export async function runAdminScript(script, args = [], stdin = null) {
    const child = Bun.spawn([process.execPath, script, ...args], {
        cwd: projectRoot,
        env: { ...process.env, NODE_ENV: "production" },
        stdin: stdin === null ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
    });
    const exitCode = await child.exited;
    if (exitCode !== 0) {
        throw new Error(
            `${script} exited ${exitCode}: ${await new Response(child.stderr).text()} ${await new Response(child.stdout).text()}`
        );
    }
}

export function registerCleanup() {
    afterEach(async () => {
        await stopApp({ discard: true });
        if (ctx.dataDir) {
            fs.rmSync(ctx.dataDir, { recursive: true, force: true });
        }
    });
}
