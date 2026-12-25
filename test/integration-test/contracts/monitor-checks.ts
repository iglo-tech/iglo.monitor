/** What the tests of the monitor types share: one check of a new monitor, and a server that counts its connections. */
import type { Socket, TCPSocketListener } from "bun";
import { number, record, string } from "./harness";
import type { Client, ContractServer, Fields } from "./harness";
import { monitorPayload } from "./payloads";

export const DOWN = 0;
export const UP = 1;
export const PENDING = 2;

/** For a check that does not wait for its timeout: long enough on a busy machine. */
export const PATIENT = 20;

/** Adds a monitor, returns what its first check stored, and deletes it. */
export async function checkOnce(client: Client, values: Fields) {
    const mark = client.mark();
    const reply = record(await client.request("add", monitorPayload(values)));
    if (reply.ok !== true) {
        throw new Error(`The monitor was refused: ${string(reply.msg)}`);
    }
    const id = number(reply.monitorID);
    const [beat] = await client.next(mark, "heartbeat", ([sent]) => record(sent).monitorID === id);
    await client.request("deleteMonitor", id, false);
    const { status, msg } = record(beat);
    return { status: number(status), msg: string(msg) };
}

/** A check gives a request what is left of its timeout, which changes by a few milliseconds. */
export function withoutTime(message: string) {
    return message.replaceAll(/\d+ms/g, "<time>ms");
}

/** Everything that a user or an operator can read after the checks, to prove that a secret is in none of it. */
export function everythingShown(server: ContractServer, shown: Array<unknown>) {
    return `${JSON.stringify(shown)}\n${server.output()}`;
}

type Handlers = {
    open?: (socket: Socket<undefined>) => void;
    data?: (socket: Socket<undefined>, data: Buffer) => void;
};

/** A TCP server on a free port. Without handlers it accepts a connection and never says anything. */
export class StandIn implements Disposable {
    accepted = 0;
    readonly #open = new Set<Socket<undefined>>();
    readonly #listener: TCPSocketListener<undefined>;

    constructor({ open, data }: Handlers = {}) {
        this.#listener = Bun.listen<undefined>({
            hostname: "127.0.0.1",
            port: 0,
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

    /** Waits until the client has closed every connection that it opened. */
    async allClosed(timeout = 5000) {
        const deadline = Date.now() + timeout;
        while (this.#open.size > 0 && Date.now() < deadline) {
            await Bun.sleep(20);
        }
        return this.#open.size === 0;
    }

    [Symbol.dispose]() {
        this.#listener.stop(true);
    }
}

/** A port on which nothing listens. */
export function refusedPort() {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const { port } = listener;
    listener.stop(true);
    return port;
}
