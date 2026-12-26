/** What the tests of the monitor types share: one check of a new monitor, and a server that counts its connections. */
import type { Socket, TCPSocketListener } from "bun";
import { expect } from "bun:test";
import { number, record, string } from "./harness";
import type { Client, ContractServer, Fields } from "./harness";
import { monitorPayload } from "./payloads";
import { once } from "node:events";
import { connect, createServer } from "node:net";

export const DOWN = 0;
export const UP = 1;
export const PENDING = 2;

/** For a check that does not wait for its timeout: long enough on a busy machine. */
export const PATIENT = 20;

/** Adds a monitor, returns what its first check stored, and deletes it. */
export async function checkBeat(client: Client, values: Fields) {
    const mark = client.mark();
    const reply = record(await client.request("add", monitorPayload(values)));
    if (reply.ok !== true) {
        throw new Error(`The monitor was refused: ${string(reply.msg)}`);
    }
    const id = number(reply.monitorID);
    const [sent] = await client.next(mark, "heartbeat", ([beat]) => record(beat).monitorID === id);
    const stored = record(await client.request("getMonitorBeats", id, 24));
    await client.request("deleteMonitor", id, false);
    const { status, msg, ping } = record(Array.isArray(stored.data) ? stored.data[0] : undefined);
    // What a client is told is what was stored.
    expect(record(sent)).toMatchObject({ status, msg });
    return { status: number(status), msg: string(msg), ping };
}

export async function checkOnce(client: Client, values: Fields) {
    const { status, msg } = await checkBeat(client, values);
    return { status, msg };
}

/** Fails if the work takes longer: without it, nothing notices a time limit that is ignored. */
export async function within<Result>(seconds: number, work: () => Promise<Result>) {
    const start = performance.now();
    const result = await work();
    expect(performance.now() - start).toBeLessThan(seconds * 1000);
    return result;
}

/** Waits until it is true, and says whether it is. */
export async function eventually(isTrue: () => boolean, timeout = 5000) {
    const deadline = Date.now() + timeout;
    while (!isTrue() && Date.now() < deadline) {
        await Bun.sleep(20);
    }
    return isTrue();
}

/** A check gives a request what is left of its timeout, which changes by a few milliseconds. */
export function withoutTime(message: string) {
    return message.replaceAll(/\d+ms/g, "<time>ms");
}

/** Fails if a secret is in the result of a check or in anything that the server has printed. */
export function expectNoSecret(server: ContractServer, result: unknown, secrets: Array<string>) {
    const shown = `${JSON.stringify(result)}\n${server.output()}`;
    for (const secret of secrets) {
        expect(shown).not.toContain(secret);
        expect(shown).not.toContain(btoa(`user:${secret}`));
    }
}

type Handlers = {
    open?: (socket: Socket<undefined>) => void;
    data?: (socket: Socket<undefined>, data: Buffer) => void;
    /** With it, the server only speaks TLS. */
    tls?: { key: string; cert: string };
};

/** A TCP server on a free port. Without handlers it accepts a connection and never says anything. */
export class StandIn implements Disposable {
    accepted = 0;
    readonly #open = new Set<Socket<undefined>>();
    readonly #listener: TCPSocketListener<undefined>;

    constructor({ open, data, tls }: Handlers = {}) {
        this.#listener = Bun.listen<undefined>({
            hostname: "127.0.0.1",
            port: 0,
            ...(tls && { tls }),
            socket: {
                open: (socket) => {
                    this.accepted += 1;
                    this.#open.add(socket);
                    open?.(socket);
                },
                data: (socket, chunk) => data?.(socket, chunk),
                // The client is done: close our side too.
                end: (socket) => void socket.end(),
                close: (socket) => void this.#open.delete(socket),
                error: (socket) => void this.#open.delete(socket),
            },
        });
    }

    get port() {
        return this.#listener.port;
    }

    /** Waits until the client has closed every connection that it opened. False if it opened none. */
    async allClosed(timeout = 5000) {
        return (await eventually(() => this.#open.size === 0, timeout)) && this.accepted > 0;
    }

    [Symbol.dispose]() {
        this.#listener.stop(true);
    }
}

const heldPort = await holdPort();

/** The local port of a connection that stays open for as long as the test file runs. */
async function holdPort() {
    const server = createServer().listen(0, "127.0.0.1").unref();
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("The listener has no port");
    }
    const client = connect(address.port, "127.0.0.1").unref();
    await once(client, "connect");
    const { localPort } = client;
    if (localPort === undefined) {
        throw new Error("The connection has no local port");
    }
    return localPort;
}

/**
 * A port on which nothing listens, so that a connection to it is refused. No parallel test can take it: a free port
 * that was just closed would not do.
 */
export function refusedPort() {
    return heldPort;
}
