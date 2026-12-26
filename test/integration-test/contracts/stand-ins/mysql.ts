/** A MySQL server that is as much of one as a monitor needs. */
import type { Socket } from "bun";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

export const scramble = Buffer.from("abcdefghijklmnopqrst");
export const ok = Buffer.from([0, 0, 0, 2, 0, 0, 0]);
const eof = Buffer.from([0xfe, 0, 0, 2, 0]);
const text = (value: string) => Buffer.concat([Buffer.from([value.length]), Buffer.from(value)]);

const sslFlag = 0x8_00;

function greeting(plugin: string) {
    // PROTOCOL_41, SECURE_CONNECTION, PLUGIN_AUTH, CONNECT_WITH_DB, SSL and the flags that every server sets.
    const capabilities = 0x00_08_a2_0f | sslFlag;
    const flags = Buffer.alloc(18);
    flags.writeUInt16LE(capabilities & 0xff_ff, 0);
    flags.writeUInt8(0xff, 2);
    flags.writeUInt16LE(2, 3);
    flags.writeUInt16LE(capabilities >>> 16, 5);
    flags.writeUInt8(scramble.length + 1, 7);
    return Buffer.concat([
        Buffer.from("\n8.0.0-fake\0"),
        Buffer.from([1, 0, 0, 0]),
        scramble.subarray(0, 8),
        Buffer.from([0]),
        flags,
        scramble.subarray(8),
        Buffer.from(`\0${plugin}\0`),
    ]);
}

export function error(code: number, message: string) {
    return Buffer.concat([Buffer.from([0xff, code & 0xff, code >>> 8]), Buffer.from(`#28000${message}`)]);
}

/** A result with text columns. */
export function table(columns: Array<string>, ...values: Array<Array<string>>) {
    const definitions = columns.map((name) =>
        Buffer.concat([
            ...["def", "", "", "", name, ""].map(text),
            Buffer.from([0x0c, 0xff, 0, 0xff, 0, 0, 0, 0xfd, 0, 0, 0, 0, 0]),
        ])
    );
    const rowPackets = values.map((row) => Buffer.concat(row.map(text)));
    return [Buffer.from([columns.length]), ...definitions, eof, ...rowPackets, eof];
}

/** A result with one text column. */
export const rows = (...values: Array<string>) => table(["value"], ...values.map((value) => [value]));

type Reply = Array<Buffer>;
export type Login = (packet: Buffer, step: number) => Reply;

const listeners: Array<{ stop: (closeConnections?: boolean) => void }> = [];

/** Stops every server that was started. */
export function stopStandIns() {
    for (const listener of listeners.splice(0)) {
        listener.stop(true);
    }
}

/**
 * One connection to the fake server. It passes the login packets to `login` until that answers with OK, and then
 * answers any query with `result`.
 */
class Session {
    #pending: Buffer = Buffer.alloc(0);
    #steps = 0;
    #authenticated = false;
    /** The connection to the TLS listener, after the client asked for TLS. */
    tunnel: Promise<Socket> | undefined;

    constructor(
        readonly login: Login,
        readonly result: Reply,
        readonly received: Array<Buffer>
    ) {}

    receive(socket: Socket<Session>, chunk: Buffer, startTls?: () => Promise<Socket>) {
        this.#pending = Buffer.concat([this.#pending, chunk]);
        while (this.#pending.length >= 4 && this.#pending.length >= 4 + this.#pending.readUIntLE(0, 3)) {
            const end = 4 + this.#pending.readUIntLE(0, 3);
            const sequence = this.#pending.readUInt8(3);
            const packet = this.#pending.subarray(4, end);
            this.#pending = this.#pending.subarray(end);
            this.received.push(packet);
            // The client asks for TLS with a login packet that ends after its flags.
            if (packet.length === 32 && startTls) {
                const handshake = this.#pending;
                this.tunnel = startTls().then((tunnel) => {
                    tunnel.write(handshake);
                    return tunnel;
                });
                return;
            }
            if (!this.#authenticated) {
                const reply = this.login(packet, this.#steps++);
                this.#authenticated = reply.includes(ok);
                send(socket, sequence + 1, reply);
            } else if (packet[0] === 3) {
                send(socket, 1, this.result);
            } else if (packet[0] === 1) {
                // The client says goodbye, and a server closes the connection then.
                socket.end();
            }
        }
    }
}

function send(socket: Socket<Session>, first: number, packets: Reply) {
    for (const [index, packet] of packets.entries()) {
        const header = Buffer.alloc(4);
        header.writeUIntLE(packet.length, 0, 3);
        header.writeUInt8(first + index, 3);
        socket.write(Buffer.concat([header, packet]));
    }
}

export function startServer(login: Login, { plugin = "mysql_native_password", result = rows("42") } = {}) {
    const received: Array<Buffer> = [];
    const local = { hostname: "127.0.0.1", port: 0 };
    const secure = Bun.listen<Session>({
        ...local,
        tls: stubCertificate,
        socket: {
            open(socket) {
                socket.data = new Session(login, result, received);
            },
            data: (socket, chunk) => socket.data.receive(socket, Buffer.from(chunk)),
        },
    });
    const open = new Set<object>();
    const plain = Bun.listen<Session>({
        ...local,
        socket: {
            open(socket) {
                open.add(socket);
                socket.data = new Session(login, result, received);
                send(socket, 0, [greeting(plugin)]);
            },
            async data(socket, chunk) {
                const bytes = Buffer.from(chunk);
                if (socket.data.tunnel !== undefined) {
                    (await socket.data.tunnel).write(bytes);
                    return;
                }
                socket.data.receive(socket, bytes, () =>
                    Bun.connect({
                        hostname: "127.0.0.1",
                        port: secure.port,
                        socket: {
                            data(_tunnel, reply) {
                                socket.write(reply);
                            },
                        },
                    })
                );
            },
            async close(socket) {
                open.delete(socket);
                (await socket.data.tunnel)?.end();
            },
        },
    });
    listeners.push(plain, secure);
    return { address: `127.0.0.1:${plain.port}`, received, openConnections: () => open.size };
}
