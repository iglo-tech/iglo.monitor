import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OutboundStub } from "./outbound-stub";

export const projectRoot = path.join(import.meta.dirname, "../../..");
const binary = process.env.IGLO_MONITOR_BINARY ? path.resolve(projectRoot, process.env.IGLO_MONITOR_BINARY) : undefined;

export const credentials = { username: "contract-admin", password: "contract-password-1", token: "" };

type ServerOptions = {
    /** Writes the database before the first start. Without it the server creates its own. */
    seed?: (databasePath: string) => void | Promise<void>;
    env?: Record<string, string>;
    /** Shell scripts that shadow programs the server looks up on its PATH. */
    programs?: Record<string, string>;
};

type Json = string | number | boolean | null | undefined | Array<Json> | Fields;

/** An object that the tests send or receive. They assert its shape instead of assuming it. */
export interface Fields {
    [name: string]: Json;
}

type ServerEvent = { event: string; args: Array<unknown> };
type Reply = { type: "reply" | "error"; value: unknown };

function reservePort() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const { port } = listener;
    listener.stop(true);
    return port;
}

export async function within<T>(promise: Promise<T>, message: string, timeout = 15_000): Promise<T> {
    let timer: Timer | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${message}`)), timeout);
    });
    try {
        return await Promise.race([promise, expired]);
    } finally {
        clearTimeout(timer);
    }
}

export async function until<T>(read: () => T | Promise<T>, message: string, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    let value = await read();
    while (!value && Date.now() < deadline) {
        await Bun.sleep(25);
        value = await read();
    }
    if (!value) {
        throw new Error(`Timed out: ${message}`);
    }
    return value;
}

export function isRecord(value: unknown): value is Fields {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function record(value: unknown) {
    if (!isRecord(value)) {
        throw new Error(`Expected an object, got ${JSON.stringify(value)}`);
    }
    return value;
}

export function number(value: unknown) {
    if (typeof value !== "number") {
        throw new TypeError(`Expected a number, got ${JSON.stringify(value)}`);
    }
    return value;
}

export function string(value: unknown) {
    if (typeof value !== "string") {
        throw new TypeError(`Expected a string, got ${JSON.stringify(value)}`);
    }
    return value;
}

/** A browser-side view of `/ws`: JSON envelopes only, no server code. */
export class Client {
    readonly events: Array<ServerEvent> = [];
    readonly errors: Array<unknown> = [];
    readonly #socket: WebSocket;
    readonly #sent = new Map<string, { event: string; replies: Array<Reply> }>();
    #nextID = 1;

    private constructor(socket: WebSocket) {
        this.#socket = socket;
        socket.addEventListener("message", (message) => this.#receive(JSON.parse(String(message.data))));
    }

    /** Resolves after the server has announced whether it needs a login, as the frontend does. */
    static async connect(url: string, headers: Record<string, string> = {}) {
        // The DOM types that this project loads do not know Bun's `headers` option.
        const construct: (target: typeof WebSocket, args: [string, Bun.WebSocketOptions]) => WebSocket =
            Reflect.construct;
        const client = new Client(construct(WebSocket, [url, { headers }]));
        await until(
            () =>
                client.closed || client.events.some(({ event }) => event === "loginRequired" || event === "autoLogin"),
            "the socket did not become ready"
        );
        if (client.closed) {
            throw new Error("The socket was refused");
        }
        return client;
    }

    get closed() {
        return this.#socket.readyState === WebSocket.CLOSED;
    }

    close() {
        this.#socket.close();
    }

    #receive(message: unknown) {
        const { type, event, args, id, message: text } = record(message);
        const values: Array<unknown> = Array.isArray(args) ? args : [];
        if (type === "event") {
            this.events.push({ event: string(event), args: values });
        } else if (type === "reply" && typeof id === "string") {
            this.#sent.get(id)?.replies.push({ type, value: values[0] });
        } else if (type === "error" && typeof id === "string") {
            this.#sent.get(id)?.replies.push({ type, value: text });
        } else {
            this.errors.push(message);
        }
    }

    sendRaw(text: string) {
        this.#socket.send(text);
    }

    /** Sends an event without asking for an acknowledgement. */
    send(event: string, ...args: Array<unknown>) {
        this.sendRaw(JSON.stringify({ type: "event", event, args }));
    }

    /** Sends an event and returns the replies that arrive for it, as they arrive. */
    track(event: string, ...args: Array<unknown>): ReadonlyArray<Reply> {
        const id = String(this.#nextID++);
        const replies: Array<Reply> = [];
        this.#sent.set(id, { event, replies });
        this.sendRaw(JSON.stringify({ type: "event", event, args, id }));
        return replies;
    }

    async request(event: string, ...args: Array<unknown>) {
        const replies = this.track(event, ...args);
        await until(() => replies.length > 0 || this.closed, `no reply to ${event}`, 30_000);
        const [reply] = replies;
        if (!reply) {
            throw new Error(`The socket closed before a reply to ${event}`);
        }
        if (reply.type === "error") {
            throw new Error(String(reply.value));
        }
        return reply.value;
    }

    /** Position in the event stream. Pass it to `next` or `since` to look only at later events. */
    mark() {
        return this.events.length;
    }

    since(mark: number, ...names: Array<string>) {
        return this.events.slice(mark).filter(({ event }) => names.length === 0 || names.includes(event));
    }

    async next(mark: number, name: string, matches: (args: Array<unknown>) => boolean = () => true) {
        const find = () => this.since(mark, name).find(({ args }) => matches(args));
        const found = await until(find, `no ${name} event`);
        return found.args;
    }

    /** Events that were answered more than once: the sign of a listener registered twice. */
    repeatedReplies() {
        return [...this.#sent.values()].flatMap(({ event, replies }) => (replies.length > 1 ? [event] : []));
    }

    async login() {
        const reply = record(await this.request("login", credentials));
        if (reply.ok !== true) {
            throw new Error(`Login failed: ${JSON.stringify(reply)}`);
        }
        return string(reply.token);
    }
}

export class ContractServer {
    readonly outbound = new OutboundStub();
    readonly dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-contract-"));
    readonly databasePath = path.join(this.dataDir, "kuma.db");
    readonly #options: ServerOptions;
    readonly #clients: Array<Client> = [];
    #process: Bun.Subprocess | undefined;
    #port = 0;

    private constructor(options: ServerOptions) {
        this.#options = options;
    }

    static async start(options: ServerOptions = {}) {
        const server = new ContractServer(options);
        try {
            const programs = path.join(server.dataDir, "bin");
            fs.mkdirSync(programs);
            for (const [name, script] of Object.entries(options.programs ?? {})) {
                fs.writeFileSync(path.join(programs, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
            }
            await options.seed?.(server.databasePath);
            await server.boot();
        } catch (error) {
            await server.dispose();
            throw error;
        }
        return server;
    }

    /** Starts a server and logs in the admin account that `setup` creates. */
    static async startWithAdmin(options: ServerOptions = {}) {
        const server = await ContractServer.start(options);
        try {
            const client = await server.connect();
            const setup = record(await client.request("setup", credentials.username, credentials.password));
            if (setup.ok !== true) {
                throw new Error(`Setup failed: ${JSON.stringify(setup)}`);
            }
            await client.login();
            return { server, client };
        } catch (error) {
            await server.dispose();
            throw error;
        }
    }

    get url() {
        return `http://127.0.0.1:${this.#port}`;
    }

    get socketUrl() {
        return `ws://127.0.0.1:${this.#port}/ws`;
    }

    async boot() {
        this.#port = reservePort();
        const command = binary ? [binary] : [process.execPath, "src/server/server.ts"];
        const proxy = this.outbound.proxyUrl;
        this.#process = Bun.spawn(
            [...command, `--port=${this.#port}`, "--host=127.0.0.1", `--data-dir=${this.dataDir}`],
            {
                cwd: projectRoot,
                // A fixed environment: nothing from the host (TZ, proxies, tokens) may change a recorded payload.
                env: {
                    PATH: `${path.join(this.dataDir, "bin")}:${process.env.PATH ?? ""}`,
                    HOME: this.dataDir,
                    TMPDIR: os.tmpdir(),
                    NODE_ENV: "production",
                    HTTP_PROXY: proxy,
                    HTTPS_PROXY: proxy,
                    NO_PROXY: "127.0.0.1,localhost",
                    NODE_TLS_REJECT_UNAUTHORIZED: "0",
                    ...this.#options.env,
                },
                stdout: process.env.IGLO_CONTRACT_DEBUG ? "inherit" : "ignore",
                stderr: process.env.IGLO_CONTRACT_DEBUG ? "inherit" : "ignore",
            }
        );
        await until(
            async () => {
                if (typeof this.#process?.exitCode === "number") {
                    throw new TypeError(`The server exited with ${this.#process.exitCode}`);
                }
                return fetch(this.url).then(
                    ({ ok }) => ok,
                    () => false
                );
            },
            "the server did not start",
            60_000
        );
    }

    async connect(headers?: Record<string, string>) {
        const client = await Client.connect(this.socketUrl, headers);
        this.#clients.push(client);
        return client;
    }

    /** Stops the server the way an operator does, so that it flushes its state, and starts it again. */
    async restart(between?: () => void) {
        this.#process?.kill("SIGTERM");
        await this.#process?.exited;
        between?.();
        await this.boot();
    }

    query(sql: string, ...params: Array<string | number | null>): Array<Fields> {
        const database = new Database(this.databasePath, { readonly: true, strict: true });
        try {
            return database.query<Fields, Array<string | number | null>>(sql).all(...params);
        } finally {
            database.close();
        }
    }

    row(sql: string, ...params: Array<string | number | null>) {
        const [row] = this.query(sql, ...params);
        return row;
    }

    /** Every row of every table, for proving that something did not change stored data. */
    dump() {
        const tables = this.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
        return Object.fromEntries(
            tables.map(({ name }) => [string(name), this.query(`SELECT * FROM "${string(name)}" ORDER BY rowid`)])
        );
    }

    repeatedReplies() {
        return this.#clients.flatMap((client) => client.repeatedReplies());
    }

    async dispose() {
        for (const client of this.#clients) {
            client.close();
        }
        this.#process?.kill("SIGKILL");
        await this.#process?.exited;
        await this.outbound.stop();
        fs.rmSync(this.dataDir, { recursive: true, force: true });
    }
}
