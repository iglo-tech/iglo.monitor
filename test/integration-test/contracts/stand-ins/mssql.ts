/** A SQL Server that is as much of one as a monitor needs. */
import type { Socket } from "bun";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

export const packetType = { reply: 4, cancel: 6, login: 0x10, prelogin: 0x12 } as const;
export const encryption = { on: 1, notSupported: 2 } as const;
const headerLength = 8;

export const ucs2 = (value: string) => Buffer.from(value, "utf16le");
/** A text with its length in characters before it, in one or two bytes. */
const shortText = (value: string) => Buffer.concat([Buffer.from([value.length]), ucs2(value)]);
const longText = (value: string) => Buffer.concat([uint16(value.length), ucs2(value)]);

function uint16(value: number) {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16LE(value);
    return bytes;
}

export function done(count = 0) {
    const token = Buffer.alloc(13);
    token.writeUInt8(0xfd);
    token.writeUInt16LE(count > 0 ? 0x10 : 0, 1);
    token.writeUInt32LE(count, 5);
    return token;
}

const cancelled = done();
cancelled.writeUInt16LE(0x20, 1);

function withLength(token: number, ...parts: Array<Buffer>) {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([token]), uint16(body.length), body]);
}

export const loginAccepted = Buffer.concat([
    withLength(0xad, Buffer.from([1, 0x74, 0, 0, 4]), shortText("fake"), Buffer.from([16, 0, 0, 0])),
    done(),
]);

export function serverError(code: number, message: string) {
    const number = Buffer.alloc(4);
    number.writeUInt32LE(code);
    const end = Buffer.concat([longText(message), shortText("fake"), shortText(""), Buffer.from([1, 0, 0, 0])]);
    return Buffer.concat([withLength(0xaa, number, Buffer.from([1, 14]), end), done()]);
}

/** A result with nvarchar columns. */
export function result(columns: Array<string>, ...rows: Array<Array<string>>) {
    const type = Buffer.from([0, 0, 0, 0, 9, 0, 0xe7, 200, 0, 9, 4, 0xd0, 0, 0x34]);
    return Buffer.concat([
        Buffer.from([0x81]),
        uint16(columns.length),
        ...columns.flatMap((name) => [type, shortText(name)]),
        ...rows.flatMap((row) => [
            Buffer.from([0xd1]),
            ...row.flatMap((value) => [uint16(ucs2(value).length), ucs2(value)]),
        ]),
        done(rows.length),
    ]);
}

function packet(type: number, body: Buffer) {
    const header = Buffer.from([type, 1, 0, 0, 0, 0, 1, 0]);
    header.writeUInt16BE(headerLength + body.length, 2);
    return Buffer.concat([header, body]);
}

function preloginReply(mode: number) {
    return Buffer.from([0, 0, 11, 0, 6, 1, 0, 17, 0, 1, 0xff, 16, 0, 0, 0, 0, 0, mode]);
}

type Options = {
    login?: Buffer;
    answer?: Buffer;
    mode?: number;
    /** The query of a monitor gets no answer. A frozen server does not confirm that the client gives it up either. */
    silence?: "query" | "frozen";
    /** Milliseconds before a login is answered. */
    loginDelay?: number;
};

const listeners: Array<{ stop: (closeConnections?: boolean) => void }> = [];

/** Stops every server that was started. */
export function stopStandIns() {
    for (const listener of listeners.splice(0)) {
        listener.stop(true);
    }
}

/** Splits what a client sends into packets. */
class PacketReader {
    #pending: Buffer = Buffer.alloc(0);

    read(chunk: Buffer) {
        this.#pending = Buffer.concat([this.#pending, chunk]);
        const packets: Array<{ type: number; body: Buffer }> = [];
        while (this.#pending.length >= headerLength && this.#pending.length >= this.#pending.readUInt16BE(2)) {
            const end = this.#pending.readUInt16BE(2);
            packets.push({ type: this.#pending.readUInt8(0), body: this.#pending.subarray(headerLength, end) });
            this.#pending = this.#pending.subarray(end);
        }
        return packets;
    }
}

type Tunnel = { client: Socket<Connection>; wrapped: boolean };
type Connection = { reader: PacketReader; negotiated: boolean; tunnel?: Promise<Socket<Tunnel>>; tunnelState?: Tunnel };

/**
 * A fake SQL Server. TLS starts inside prelogin packets: the handshake is passed to a TLS listener without the packet
 * headers, and everything after the handshake as it is.
 */
export function startServer({
    login = loginAccepted,
    answer = result([""], ["1"]),
    mode = encryption.notSupported,
    silence,
    loginDelay = 0,
}: Options = {}) {
    const received: Array<{ type: number; body: Buffer }> = [];
    const local = { hostname: "127.0.0.1", port: 0 };
    const reply = (socket: { write: (data: Buffer) => number }, message: { type: number; body: Buffer }) => {
        received.push(message);
        if (message.type === packetType.prelogin) {
            socket.write(packet(packetType.reply, preloginReply(mode)));
        } else {
            // Before its first query the client sends the settings of the connection, and a query to test it.
            const isSetup = ["set ansi_nulls on", "SELECT 1;"].some((text) => message.body.includes(ucs2(text)));
            const isLogin = message.type === packetType.login;
            if (message.type === packetType.cancel) {
                if (silence !== "frozen") {
                    // The end of the query, and then the confirmation.
                    socket.write(packet(packetType.reply, done()));
                    socket.write(packet(packetType.reply, cancelled));
                }
            } else if (isLogin) {
                setTimeout(() => socket.write(packet(packetType.reply, login)), loginDelay);
            } else if (silence === undefined || isSetup) {
                socket.write(packet(packetType.reply, isSetup ? done() : answer));
            }
        }
    };
    const secure = Bun.listen<PacketReader>({
        ...local,
        tls: stubCertificate,
        socket: {
            open(socket) {
                socket.data = new PacketReader();
            },
            data(socket, chunk) {
                for (const message of socket.data.read(Buffer.from(chunk))) {
                    reply(socket, message);
                }
            },
        },
    });
    const open = new Set<object>();
    const plain = Bun.listen<Connection>({
        ...local,
        socket: {
            open(socket) {
                open.add(socket);
                socket.data = { reader: new PacketReader(), negotiated: false };
            },
            async data(socket, chunk) {
                const bytes = Buffer.from(chunk);
                const connection = socket.data;
                if (connection.tunnelState && bytes[0] !== packetType.prelogin) {
                    connection.tunnelState.wrapped = false;
                    (await connection.tunnel)?.write(bytes);
                    return;
                }
                for (const message of connection.reader.read(bytes)) {
                    if (mode !== encryption.on || !connection.negotiated) {
                        connection.negotiated = true;
                        reply(socket, message);
                        continue;
                    }
                    connection.tunnelState ??= { client: socket, wrapped: true };
                    connection.tunnel ??= Bun.connect<Tunnel>({
                        hostname: "127.0.0.1",
                        port: secure.port,
                        data: connection.tunnelState,
                        socket: {
                            data({ data }, output) {
                                const bytesOut = Buffer.from(output);
                                data.client.write(data.wrapped ? packet(packetType.prelogin, bytesOut) : bytesOut);
                            },
                        },
                    });
                    (await connection.tunnel).write(message.body);
                }
            },
            async close(socket) {
                open.delete(socket);
                (await socket.data.tunnel)?.end();
            },
        },
    });
    listeners.push(plain, secure);
    return { address: `127.0.0.1,${plain.port}`, received, openConnections: () => open.size };
}
