import type { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { number, record, string } from "@/../test/integration-test/contracts/harness";
import type { Fields, Json } from "@/../test/integration-test/contracts/harness";
import { launchServer } from "@/../test/integration-test/server-process";

export const projectRoot = path.join(import.meta.dirname, "../../..");
export const binaryPath = process.env.IGLO_MONITOR_BINARY
    ? path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)
    : null;
interface Context {
    dataDir: string;
    sink: Bun.Server<undefined> | null;
}

// Per-file state shared by the helpers and the tests that use them.
export const ctx: Context = { dataDir: "", sink: null };
let appProcess: ReturnType<typeof launchServer>["child"] | null = null;
const sockets: Array<WebSocket> = [];

/** What waits for the answer to one request: a single reply, or every reply that arrives. */
type Waiting =
    | { resolve: (reply: Json) => void; reject: (error: Error) => void }
    | { replies: Array<Json>; firstReply: () => void };

export async function startApp() {
    const server = launchServer({
        dataDirectory: ctx.dataDir,
        env: { ...process.env, NODE_ENV: "production", IGLO_MONITOR_WS_ORIGIN_CHECK: "bypass" },
    });
    appProcess = server.child;
    return await server.listening();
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
            Bun.sleep(5000).then(() => {
                throw new Error("iglo.monitor did not stop");
            }),
        ]);
    }
    appProcess = null;
}

export async function connect(port: number) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(socket);
    const callbacks = new Map<string, Waiting>();
    const events = new Map<string, Array<(data: Json) => void>>();
    let nextID = 1;
    const ready = new Promise<void>((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
        socket.addEventListener("message", (event) => {
            const message = record(JSON.parse(String(event.data)));
            const data = Array.isArray(message.args) ? message.args[0] : undefined;
            if (message.type === "event") {
                const name = string(message.event);
                if (name === "loginRequired" || name === "autoLogin") {
                    resolve();
                }
                const waiters = events.get(name) ?? [];
                events.set(name, []);
                waiters.forEach((waiter) => waiter(data));
            } else if ((message.type === "reply" || message.type === "error") && message.id) {
                const id = string(message.id);
                const callback = callbacks.get(id);
                if (callback) {
                    if ("replies" in callback) {
                        callback.replies.push(message.type === "error" ? { error: message.message } : data);
                        callback.firstReply();
                        return;
                    }
                    callbacks.delete(id);
                    if (message.type === "error") {
                        callback.reject(new Error(String(message.message)));
                    } else {
                        callback.resolve(data);
                    }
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
        /** Fails if the reply is no object. */
        async request(event: string, ...args: Array<unknown>): Promise<Fields> {
            const id = String(nextID++);
            const reply = new Promise<Json>((resolve, reject) => {
                callbacks.set(id, { resolve, reject });
            });
            socket.send(JSON.stringify({ type: "event", event, args, id }));
            return record(
                await Promise.race([
                    reply,
                    Bun.sleep(10_000).then(() => {
                        throw new Error(`No reply for ${event}`);
                    }),
                ])
            );
        },
        async requestReplies(event: string, ...args: Array<unknown>) {
            const id = String(nextID++);
            const replies: Array<Json> = [];
            const { promise: received, resolve: firstReply } = Promise.withResolvers<void>();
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
        nextEvent(name: string) {
            return new Promise<Json>((resolve) => {
                events.set(name, [...(events.get(name) ?? []), resolve]);
            });
        },
    };
}

export async function waitFor<T>(check: () => T | Promise<T>, timeout = 10_000) {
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

export function userID(database: Database, username: string) {
    return number(record(database.query("SELECT id FROM user WHERE username = ?").get(username)).id);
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

export function registerCleanup() {
    afterEach(async () => {
        await stopApp({ discard: true });
        void ctx.sink?.stop(true);
        ctx.sink = null;
        if (ctx.dataDir) {
            fs.rmSync(ctx.dataDir, { recursive: true, force: true });
        }
    });
}
