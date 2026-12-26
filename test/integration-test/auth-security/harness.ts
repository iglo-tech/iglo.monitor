import { afterEach } from "bun:test";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { record, string } from "@/../test/integration-test/contracts/harness";
import type { Fields, Json } from "@/../test/integration-test/contracts/harness";
import { launchServer } from "@/../test/integration-test/server-process";

export const projectRoot = path.join(import.meta.dirname, "../../..");
export const binaryPath = process.env.IGLO_MONITOR_BINARY
    ? path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY)
    : null;

// Per-file state shared by the helpers and the tests that use them.
export const ctx = { dataDir: "" };
let appProcess: ReturnType<typeof launchServer>["child"] | null = null;
const sockets: Array<WebSocket> = [];

export function withTimeout<T>(promise: Promise<T>, timeout: number, message: string) {
    let timeoutID: Timer | undefined;
    return Promise.race([
        promise,
        new Promise<never>((_, reject) => {
            timeoutID = setTimeout(() => reject(new Error(message)), timeout);
        }),
    ]).finally(() => clearTimeout(timeoutID));
}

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
            await withTimeout(processToStop.exited, 5000, "iglo.monitor did not stop after SIGTERM");
        } catch {
            processToStop.kill("SIGKILL");
            await processToStop.exited;
        }
    }

    appProcess = null;
}

export async function connectRealtime(port: number, headers: Record<string, string> = {}) {
    // The DOM types that this project loads do not know Bun's `headers` option.
    const construct: (target: typeof WebSocket, args: [string, Bun.WebSocketOptions]) => WebSocket = Reflect.construct;
    const socket = construct(WebSocket, [`ws://127.0.0.1:${port}/ws`, { headers }]);
    sockets.push(socket);
    const callbacks = new Map<string, { resolve: (reply: Json) => void; reject: (error: Error) => void }>();
    let nextID = 1;

    const ready = new Promise<void>((resolve, reject) => {
        socket.addEventListener("error", () => reject(new Error("WebSocket connection failed")), { once: true });
        socket.addEventListener("close", () => reject(new Error("WebSocket closed before handlers were ready")), {
            once: true,
        });
        socket.addEventListener("message", (event) => {
            const message = record(JSON.parse(String(event.data)));
            if (message.type === "event" && (message.event === "loginRequired" || message.event === "autoLogin")) {
                resolve();
            } else if ((message.type === "reply" || message.type === "error") && message.id) {
                const id = string(message.id);
                const callback = callbacks.get(id);
                if (callback) {
                    callbacks.delete(id);
                    if (message.type === "error") {
                        callback.reject(new Error(String(message.message)));
                    } else {
                        callback.resolve(Array.isArray(message.args) ? message.args[0] : undefined);
                    }
                }
            }
        });
    });

    await withTimeout(ready, 10_000, "WebSocket handlers were not ready");

    /** Sends an event and returns its reply, whatever its type is. */
    const exchange = (event: string, ...args: Array<unknown>) => {
        const id = String(nextID++);
        const reply = new Promise<Json>((resolve, reject) => {
            callbacks.set(id, { resolve, reject });
        });
        socket.send(JSON.stringify({ type: "event", event, args, id }));
        return withTimeout(reply, 15_000, `No reply for WebSocket event ${event}`);
    };
    return {
        socket,
        exchange,
        /** As `exchange`, but fails if the reply is no object. */
        async request(event: string, ...args: Array<unknown>): Promise<Fields> {
            return record(await exchange(event, ...args));
        },
    };
}

/**
 * Test-only Argon2id hash with minimal cost, for fixtures written straight into
 * the database. Bun reads the cost from the stored hash, so verifying against
 * it is fast while the server code path stays the production one.
 */
export function lowCostPasswordHash(password: string) {
    return Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 256, timeCost: 1 });
}

export function totp(uri: Json, offset = 0) {
    const encoded = string(new URL(string(uri)).searchParams.get("secret"));
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let bits = "";
    for (const character of encoded) {
        bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
    }
    const secret = Buffer.from(Array.from(bits.matchAll(/.{8}/g), ([byte]) => Number.parseInt(byte, 2)));
    const counter = Math.floor(Date.now() / 30_000) + offset;
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32BE(Math.floor(counter / 0x1_00_00_00_00), 0);
    buffer.writeUInt32BE(counter >>> 0, 4);
    const digest = createHmac("sha1", secret).update(buffer).digest();
    const index = digest.readUInt8(digest.length - 1) & 0x0f;
    return String((digest.readUInt32BE(index) & 0x7f_ff_ff_ff) % 1_000_000).padStart(6, "0");
}

export async function runAdminScript(script: string, args: Array<string> = [], stdin: string | null = null) {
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
