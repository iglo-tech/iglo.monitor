// @ts-nocheck

import { afterEach, expect } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const projectRoot = path.join(import.meta.dirname, "../../..");
export const binaryPath = process.env.IGLO_MONITOR_BINARY
    ? path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)
    : null;
// Per-file state shared by the helpers and the tests that use them.
export const ctx = { dataDir: null, sink: null };
let appProcess;
let sockets = [];

export function reservePort() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = listener.port;
    listener.stop(true);
    return port;
}

export async function startApp() {
    const port = reservePort();
    const command = binaryPath
        ? [binaryPath, `--port=${port}`, "--host=127.0.0.1", `--data-dir=${ctx.dataDir}`]
        : [process.execPath, "src/server/server.ts", `--port=${port}`, "--host=127.0.0.1", `--data-dir=${ctx.dataDir}`];
    appProcess = Bun.spawn(command, {
        cwd: projectRoot,
        env: { ...process.env, NODE_ENV: "production", IGLO_MONITOR_WS_ORIGIN_CHECK: "bypass" },
        stdout: process.env.DEBUG_MAINTENANCE_TEST ? "inherit" : "ignore",
        stderr: process.env.DEBUG_MAINTENANCE_TEST ? "inherit" : "ignore",
    });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        if (appProcess.exitCode !== null) {
            throw new Error(`iglo.monitor exited with ${appProcess.exitCode}`);
        }
        try {
            if ((await fetch(`http://127.0.0.1:${port}`)).ok) {
                return port;
            }
        } catch {}
        await Bun.sleep(50);
    }
    throw new Error("iglo.monitor did not start");
}

/**
 * Stops the app. Tests that restart the app use the default graceful SIGTERM.
 * Cleanup passes `{ discard: true }`: the data directory is deleted next, so it
 * kills the process outright instead of waiting for the graceful shutdown.
 */
export async function stopApp({ discard = false } = {}) {
    for (const socket of sockets.splice(0)) {
        socket.close();
    }
    if (appProcess?.exitCode === null && discard) {
        appProcess.kill("SIGKILL");
        await appProcess.exited;
    } else if (appProcess?.exitCode === null) {
        appProcess.kill("SIGTERM");
        await Promise.race([
            appProcess.exited,
            Bun.sleep(5_000).then(() => {
                throw new Error("iglo.monitor did not stop");
            }),
        ]);
    }
    appProcess = null;
}

export async function connect(port) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(socket);
    const callbacks = new Map();
    const events = new Map();
    let nextID = 1;
    const ready = new Promise((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
        socket.addEventListener("message", (event) => {
            const message = JSON.parse(String(event.data));
            if (message.type === "event") {
                if (message.event === "loginRequired" || message.event === "autoLogin") {
                    resolve();
                }
                const waiters = events.get(message.event) || [];
                events.set(message.event, []);
                waiters.forEach((waiter) => waiter(message.args?.[0]));
            } else if ((message.type === "reply" || message.type === "error") && message.id) {
                const callback = callbacks.get(message.id);
                if (callback) {
                    if (callback.replies) {
                        callback.replies.push(
                            message.type === "error" ? { error: message.message } : message.args?.[0]
                        );
                        callback.firstReply();
                        return;
                    }
                    callbacks.delete(message.id);
                    message.type === "error"
                        ? callback.reject(new Error(message.message))
                        : callback.resolve(message.args?.[0]);
                }
            }
        });
    });
    await Promise.race([
        ready,
        Bun.sleep(10_000).then(() => {
            throw new Error("WebSocket was not ready");
        }),
    ]);
    return {
        request(event, ...args) {
            const id = String(nextID++);
            const reply = new Promise((resolve, reject) => callbacks.set(id, { resolve, reject }));
            socket.send(JSON.stringify({ type: "event", event, args, id }));
            return Promise.race([
                reply,
                Bun.sleep(10_000).then(() => {
                    throw new Error(`No reply for ${event}`);
                }),
            ]);
        },
        async requestReplies(event, ...args) {
            const id = String(nextID++);
            const replies = [];
            let firstReply;
            const received = new Promise((resolve) => (firstReply = resolve));
            callbacks.set(id, { replies, firstReply });
            socket.send(JSON.stringify({ type: "event", event, args, id }));
            await Promise.race([
                received,
                Bun.sleep(10_000).then(() => {
                    throw new Error(`No reply for ${event}`);
                }),
            ]);
            await Bun.sleep(300);
            callbacks.delete(id);
            return replies;
        },
        nextEvent(name) {
            return new Promise((resolve) => events.set(name, [...(events.get(name) || []), resolve]));
        },
    };
}

export async function waitFor(check, timeout = 10_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        const value = await check();
        if (value) {
            return value;
        }
        await Bun.sleep(100);
    }
    throw new Error("Timed out waiting for maintenance state");
}

export function maintenance() {
    return {
        title: "Owner-only maintenance",
        description: "private schedule",
        active: true,
        strategy: "manual",
        intervalDay: 1,
        timezoneOption: "UTC",
        dateRange: [null, null],
        timeRange: [
            { hours: 10, minutes: 0 },
            { hours: 11, minutes: 0 },
        ],
        weekdays: [],
        daysOfMonth: [],
        durationMinutes: 60,
        cron: "0 10 * * *",
    };
}

export async function setupStatusPage(slug) {
    ctx.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-maintenance-"));
    let port = await startApp();
    const bootstrap = await connect(port);
    expect((await bootstrap.request("setup", "owner", "owner-password")).ok).toBe(true);
    await stopApp();

    const db = new Database(path.join(ctx.dataDir, "kuma.db"));
    const statusPageID = Number(
        db.query("INSERT INTO status_page (slug, title, icon, theme) VALUES (?, ?, '', 'auto')").run(slug, slug)
            .lastInsertRowid
    );
    db.close();
    port = await startApp();
    const owner = await connect(port);
    expect((await owner.request("login", { username: "owner", password: "owner-password", token: "" })).ok).toBe(true);
    return { owner, port, statusPageID };
}

export async function publicStatusPage(port, slug) {
    const response = await fetch(`http://127.0.0.1:${port}/api/status-page/${slug}`);
    expect(response.ok).toBe(true);
    return response.json();
}

export async function publicMaintenance(port, slug) {
    return (await publicStatusPage(port, slug)).maintenanceList;
}

export function registerCleanup() {
    afterEach(async () => {
        await stopApp({ discard: true });
        ctx.sink?.stop(true);
        ctx.sink = null;
        if (ctx.dataDir) {
            fs.rmSync(ctx.dataDir, { recursive: true, force: true });
        }
    });
}
