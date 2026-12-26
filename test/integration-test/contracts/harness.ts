import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { launchServer } from "@/../test/integration-test/server-process";
import { OutboundStub } from "./outbound-stub";

export const projectRoot = path.join(import.meta.dirname, "../../..");

export const credentials = { username: "contract-admin", password: "contract-password-1", token: "" };

/** The account of `connectOtherAccount`. */
export const otherUsername = "contract-other";

type ServerOptions = {
    /** Writes the database before the first start. Without it the server creates its own. */
    seed?: (databasePath: string) => void | Promise<void>;
    env?: Record<string, string>;
    /** Shell scripts that shadow programs the server looks up on its PATH. */
    programs?: Record<string, string>;
};

export type Json = string | number | boolean | null | undefined | Array<Json> | Fields;

/** An object that the tests send or receive. They assert its shape instead of assuming it. */
export interface Fields {
    [name: string]: Json;
}

type ServerEvent = { event: string; args: Array<unknown> };
/** A reply as it arrived, without its ID, and the number of events that arrived before it. */
type Reply = { envelope: Fields; position: number };

/** The fields of each frame that the server may send. An error has an ID only if the request had one. */
const frameFields = new Map([
    ["event", ["args", "event", "type"]],
    ["reply", ["args", "id", "type"]],
    ["error", ["message", "type"]],
]);

/** Says what is wrong with a frame, or returns `undefined`. Nothing is repaired: the browser client does not either. */
function frameProblem(frame: unknown) {
    if (!isRecord(frame)) {
        return "it is not an object";
    }
    const { type, event, args, id, message } = frame;
    const fields = typeof type === "string" ? frameFields.get(type) : undefined;
    if (!fields) {
        return "its type is unknown";
    }
    const names = Object.keys(frame).filter((name) => type !== "error" || name !== "id");
    if (names.sort().join() !== fields.join()) {
        return `it does not have exactly the fields ${fields.join(", ")}`;
    }
    if (type !== "error" && !Array.isArray(args)) {
        return "its args are not an array";
    }
    if (type === "event" && typeof event !== "string") {
        return "its event is not a string";
    }
    if (type === "error" && typeof message !== "string") {
        return "its message is not a string";
    }
    return "id" in frame && typeof id !== "string" ? "its id is not a string" : undefined;
}

function parseFrame(data: unknown) {
    if (typeof data !== "string") {
        return { problem: "it is not text" };
    }
    try {
        const frame: unknown = JSON.parse(data);
        const problem = frameProblem(frame);
        return problem === undefined ? { frame: record(frame) } : { problem };
    } catch {
        return { problem: "it is not JSON" };
    }
}

/** Opens the database of a running server. Without a wait, a write fails when the server is writing at that moment. */
export function openDatabase(file: string, options: { readonly?: boolean } = {}) {
    const database = new Database(file, { ...options, strict: true });
    database.run("PRAGMA busy_timeout = 5000");
    return database;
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
        await Bun.sleep(5);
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
    /** Errors that answer no request of this client. A test that provokes one takes it out. */
    readonly errors: Array<Fields> = [];
    /** Frames that break the protocol. The next wait fails, and so does the end of the file. */
    readonly problems: Array<string> = [];
    readonly #socket: WebSocket;
    readonly #sent = new Map<string, { event: string; replies: Array<Reply> }>();
    #nextID = 1;

    private constructor(socket: WebSocket) {
        this.#socket = socket;
        socket.addEventListener("message", ({ data }) => this.#receive(data));
    }

    /** Resolves after the server has announced whether it needs a login, as the frontend does. */
    static async connect(url: string, headers: Record<string, string> = {}) {
        // The DOM types that this project loads do not know Bun's `headers` option.
        const construct: (target: typeof WebSocket, args: [string, Bun.WebSocketOptions]) => WebSocket =
            Reflect.construct;
        const client = new Client(construct(WebSocket, [url, { headers }]));
        await until(() => {
            client.checkFrames();
            return (
                client.closed || client.events.some(({ event }) => event === "loginRequired" || event === "autoLogin")
            );
        }, "the socket did not become ready");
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

    #receive(data: unknown) {
        const { frame, problem } = parseFrame(data);
        if (!frame) {
            this.problems.push(`The server sent a malformed frame, ${problem}: ${String(data)}`);
            return;
        }
        const { id, ...envelope } = frame;
        const sent = this.#sent.get(String(id));
        if (Array.isArray(envelope.args) && envelope.type === "event") {
            this.events.push({ event: string(envelope.event), args: envelope.args });
        } else if (sent) {
            sent.replies.push({ envelope, position: this.events.length });
        } else if (envelope.type === "error") {
            this.errors.push(frame);
        } else {
            this.problems.push(`The server sent a reply to a request that was not made: ${String(data)}`);
        }
    }

    /** Fails if the server broke the protocol. Every wait calls this. */
    checkFrames() {
        if (this.problems.length > 0) {
            throw new Error(this.problems.join("\n"));
        }
    }

    sendRaw(text: string | Buffer<ArrayBuffer>) {
        this.#socket.send(text);
    }

    /** Sends a message over 64 KiB in pieces, as the page does. */
    #send(text: string) {
        const bytes = Buffer.from(text);
        const length = 64 * 1024 - 1;
        const starts = Array.from({ length: Math.ceil(bytes.length / length) }, (_, n) => n * length);
        if (bytes.length <= length + 1) {
            this.sendRaw(text);
            return;
        }
        for (const start of starts) {
            const more = start + length < bytes.length ? 1 : 0;
            this.sendRaw(Buffer.concat([Buffer.of(more), bytes.subarray(start, start + length)]));
        }
    }

    /** Sends an event without asking for an acknowledgement. */
    send(event: string, ...args: Array<unknown>) {
        this.#send(JSON.stringify({ type: "event", event, args }));
    }

    /** Sends an event and returns the replies that arrive for it, as they arrive. */
    track(event: string, ...args: Array<unknown>): ReadonlyArray<Reply> {
        const id = String(this.#nextID++);
        const replies: Array<Reply> = [];
        this.#sent.set(id, { event, replies });
        this.#send(JSON.stringify({ type: "event", event, args, id }));
        return replies;
    }

    async request(event: string, ...args: Array<unknown>) {
        return (await this.exchange(event, ...args)).reply;
    }

    /** Sends an event and returns its reply with the events that arrived before the reply. */
    async exchange(event: string, ...args: Array<unknown>) {
        const mark = this.mark();
        const replies = this.track(event, ...args);
        await until(
            () => {
                this.checkFrames();
                return replies.length > 0 || this.closed;
            },
            `no reply to ${event}`,
            30_000
        );
        const [reply] = replies;
        if (!reply) {
            throw new Error(`The socket closed before a reply to ${event}`);
        }
        const { envelope, position } = reply;
        if (envelope.type === "error") {
            throw new Error(String(envelope.message));
        }
        const { args: values } = envelope;
        if (!Array.isArray(values) || values.length > 1) {
            throw new Error(`${event} replied with more than one value: ${JSON.stringify(envelope)}`);
        }
        return { reply: values[0], before: this.events.slice(mark, position), position };
    }

    /** Position in the event stream. Pass it to `next` or `since` to look only at later events. */
    mark() {
        return this.events.length;
    }

    /**
     * Waits until this client has received everything that the server sent it so far, and returns the position
     * after it. Answers to HTTP requests and to other clients say nothing about this connection, so call this
     * before a check for the exact events, or for none, that follow something done through another connection.
     */
    async settle() {
        await this.request("needSetup");
        return this.mark();
    }

    since(mark: number, ...names: Array<string>) {
        return this.events.slice(mark).filter(({ event }) => names.length === 0 || names.includes(event));
    }

    async next(mark: number, name: string, matches: (args: Array<unknown>) => boolean = () => true) {
        const find = () => {
            this.checkFrames();
            return this.since(mark, name).find(({ args }) => matches(args));
        };
        const found = await until(find, `no ${name} event`);
        return found.args;
    }

    /** Events that were answered more than once: the sign of a listener registered twice. */
    repeatedReplies() {
        return [...this.#sent.values()].flatMap(({ event, replies }) => (replies.length > 1 ? [event] : []));
    }

    async login(username = credentials.username) {
        const reply = record(await this.request("login", { ...credentials, username }));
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
    readonly #outputs: Array<{ text: string }> = [];
    #port = 0;

    private constructor(options: ServerOptions) {
        this.#options = options;
    }

    /** Prepares a data directory without starting a server. The caller calls `boot` and `dispose`. */
    static async prepare(options: ServerOptions = {}) {
        const server = new ContractServer(options);
        const programs = path.join(server.dataDir, "bin");
        fs.mkdirSync(programs);
        for (const [name, script] of Object.entries(options.programs ?? {})) {
            fs.writeFileSync(path.join(programs, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
        }
        await options.seed?.(server.databasePath);
        return server;
    }

    static async start(options: ServerOptions = {}) {
        const server = await ContractServer.prepare(options);
        try {
            await server.boot();
        } catch (error) {
            return server.#fail(error);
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
            return server.#fail(error);
        }
    }

    get url() {
        return `http://127.0.0.1:${this.#port}`;
    }

    get socketUrl() {
        return `ws://127.0.0.1:${this.#port}/ws`;
    }

    async boot() {
        const proxy = this.outbound.proxyUrl;
        const server = launchServer({
            dataDirectory: this.dataDir,
            // A fixed environment: nothing from the host (TZ, proxies, tokens) may change a recorded payload.
            env: {
                PATH: `${path.join(this.dataDir, "bin")}:${process.env.PATH ?? ""}`,
                HOME: this.dataDir,
                TMPDIR: os.tmpdir(),
                // Empty means UTC to the runtime and "not set" to the server. Without it, the host's zone counts.
                TZ: "",
                NODE_ENV: "production",
                HTTP_PROXY: proxy,
                HTTPS_PROXY: proxy,
                NO_PROXY: "127.0.0.1,localhost",
                NODE_TLS_REJECT_UNAUTHORIZED: "0",
                ...this.#options.env,
            },
        });
        this.#process = server.child;
        this.#outputs.push(server.output);
        this.#port = await server.listening(60_000);
    }

    /** The memory that the server uses now, in KiB. */
    memory() {
        const { stdout } = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(this.#process?.pid)]);
        const memory = Number(stdout.toString());
        if (!memory) {
            throw new Error("ps did not say how much memory the server uses");
        }
        return memory;
    }

    /** Everything that the server has printed, also before a restart. */
    output() {
        return this.#outputs.map(({ text }) => text).join("");
    }

    /**
     * Logs in a second account. The product has one, but every row has an owner that the server checks.
     */
    async connectOtherAccount() {
        const password = await Bun.password.hash(credentials.password, {
            algorithm: "argon2id",
            memoryCost: 8,
            timeCost: 1,
        });
        const database = openDatabase(this.databasePath);
        database.run("INSERT INTO user (username, password, active) VALUES (?, ?, 1)", [otherUsername, password]);
        database.close();
        const client = await this.connect();
        await client.login(otherUsername);
        return client;
    }

    async connect(headers?: Record<string, string>) {
        const client = await Client.connect(this.socketUrl, headers);
        this.#clients.push(client);
        return client;
    }

    /** Stops the server the way an operator does, so that it flushes its state, and starts it again. */
    async restart(between?: () => void | Promise<void>) {
        this.#process?.kill("SIGTERM");
        await this.#process?.exited;
        await between?.();
        await this.boot();
    }

    query(sql: string, ...params: Array<string | number | null>): Array<Fields> {
        const database = openDatabase(this.databasePath, { readonly: true });
        try {
            return database.query<Fields, Array<string | number | null>>(sql).all(...params);
        } finally {
            database.close();
        }
    }

    /** Changes the database, for a state that would take hours to reach. */
    execute(sql: string, ...params: Array<string | number | null>) {
        const database = openDatabase(this.databasePath);
        try {
            database.query(sql).run(...params);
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
        const problems = this.#clients.flatMap((client) => [
            ...client.problems,
            ...client.errors.map((error) => `The server sent an error that no test expects: ${JSON.stringify(error)}`),
        ]);
        if (problems.length > 0) {
            throw new Error(problems.join("\n"));
        }
    }

    /** Runs `work`, then disposes of the server, also when `work` fails. */
    async during<T>(work: () => Promise<T>) {
        let result: T;
        try {
            result = await work();
        } catch (error) {
            return this.#fail(error);
        }
        await this.dispose();
        return result;
    }

    /** Disposes of the server and throws `failure`. If that fails too, both errors are reported. */
    async #fail(failure: unknown): Promise<never> {
        const [disposal] = await Promise.allSettled([this.dispose()]);
        throw disposal.status === "rejected" ? new AggregateError([failure, disposal.reason]) : failure;
    }
}
