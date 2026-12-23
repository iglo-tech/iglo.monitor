import { afterEach, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { UP } from "@/constants";
import { MssqlMonitorType } from "@/server/monitor-types/mssql";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

const packetType = { reply: 4, login: 0x10, prelogin: 0x12 } as const;
const encryption = { on: 1, notSupported: 2 } as const;
const headerLength = 8;

const ucs2 = (value: string) => Buffer.from(value, "utf16le");
/** A text with its length in characters before it, in one or two bytes. */
const shortText = (value: string) => Buffer.concat([Buffer.from([value.length]), ucs2(value)]);
const longText = (value: string) => Buffer.concat([uint16(value.length), ucs2(value)]);

function uint16(value: number) {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16LE(value);
    return bytes;
}

function done(count = 0) {
    const token = Buffer.alloc(13);
    token.writeUInt8(0xfd);
    token.writeUInt16LE(count > 0 ? 0x10 : 0, 1);
    token.writeUInt32LE(count, 5);
    return token;
}

function withLength(token: number, ...parts: Array<Buffer>) {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([token]), uint16(body.length), body]);
}

const loginAccepted = Buffer.concat([
    withLength(0xad, Buffer.from([1, 0x74, 0, 0, 4]), shortText("fake"), Buffer.from([16, 0, 0, 0])),
    done(),
]);

function serverError(code: number, message: string) {
    const number = Buffer.alloc(4);
    number.writeUInt32LE(code);
    const end = Buffer.concat([longText(message), shortText("fake"), shortText(""), Buffer.from([1, 0, 0, 0])]);
    return Buffer.concat([withLength(0xaa, number, Buffer.from([1, 14]), end), done()]);
}

/** A result with nvarchar columns. */
function result(columns: Array<string>, ...rows: Array<Array<string>>) {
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

type Options = { login?: Buffer; answer?: Buffer; mode?: number };

const listeners: Array<{ stop: (closeConnections?: boolean) => void }> = [];

afterEach(() => {
    for (const listener of listeners.splice(0)) {
        listener.stop(true);
    }
});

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
function startServer({
    login = loginAccepted,
    answer = result([""], ["1"]),
    mode = encryption.notSupported,
}: Options = {}) {
    const received: Array<{ type: number; body: Buffer }> = [];
    const local = { hostname: "127.0.0.1", port: 0 };
    const reply = (socket: { write: (data: Buffer) => number }, message: { type: number; body: Buffer }) => {
        received.push(message);
        if (message.type === packetType.prelogin) {
            socket.write(packet(packetType.reply, preloginReply(mode)));
        } else {
            // Before its first query the client sends the settings of the connection.
            const isSettings = message.body.includes(ucs2("set ansi_nulls on"));
            const body = message.type === packetType.login ? login : answer;
            socket.write(packet(packetType.reply, isSettings ? done() : body));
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
    const plain = Bun.listen<Connection>({
        ...local,
        socket: {
            open(socket) {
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
                (await socket.data.tunnel)?.end();
            },
        },
    });
    listeners.push(plain, secure);
    return { address: `127.0.0.1,${plain.port}`, received };
}

async function check(connectionString: string, values: { databaseQuery?: string; conditions?: string } = {}) {
    const heartbeat = { status: 0, msg: "" };
    const monitor = { databaseConnectionString: connectionString, conditions: "[]", timeout: 5, ...values };
    await new MssqlMonitorType().check(monitor, heartbeat, {});
    return heartbeat;
}

/** The message of the error that a check ends with. */
async function failure(...args: Parameters<typeof check>) {
    try {
        await check(...args);
    } catch (error) {
        return String(error);
    }
    throw new Error("The check did not fail");
}

const login = (address: string, options = "Encrypt=false") =>
    `Server=${address};Database=shop;User Id=user;Password=s3cret;${options}`;

describe("MssqlMonitorType with a fake server", () => {
    test("logs in with the user and database of the connection string, and counts the rows", async () => {
        const { address, received } = startServer({ answer: result(["name"], ["a"], ["b"]) });
        expect(await check(login(address), { databaseQuery: "SELECT name FROM users" })).toMatchObject({
            status: UP,
            msg: "Rows: 2",
        });
        const sent = received.find(({ type }) => type === packetType.login)?.body;
        expect(sent?.includes(ucs2("user"))).toBe(true);
        expect(sent?.includes(ucs2("shop"))).toBe(true);
        expect(received.at(-1)?.body.includes(ucs2("SELECT name FROM users"))).toBe(true);
    });

    test("compares a single value with the conditions", async () => {
        const { address } = startServer({ answer: result([""], ["42"]) });
        const condition = { type: "expression", andOr: "and", variable: "result", operator: "equals" };
        const values = (value: string) => ({ conditions: JSON.stringify([{ ...condition, value }]) });
        expect(await check(login(address), values("42"))).toMatchObject({ status: UP });
        expect(await failure(login(address), values("7"))).toContain(
            "Query result did not meet the specified conditions (42)"
        );
    });

    test("reports the error of a refused login", async () => {
        const { address } = startServer({ login: serverError(18_456, "Login failed for user 'user'.") });
        const message = await failure(login(address));
        expect(message).toBe("Error: Database connection/query failed: Login failed for user 'user'.");
    });

    test("uses TLS by default, and verifies the certificate", async () => {
        const { address, received } = startServer({ mode: encryption.on });
        expect(await failure(login(address, ""))).toMatch(/certificate/);
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address, "TrustServerCertificate=true"))).toMatchObject({
            status: UP,
            msg: "Rows: 1",
        });
    });

    test("does not log in to a server without TLS unless the connection string turns encryption off", async () => {
        const { address, received } = startServer();
        expect(await failure(login(address, "Encrypt=true;TrustServerCertificate=true"))).toMatch(/encrypt/i);
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address))).toMatchObject({ status: UP });
    });

    test("names an option that must be a number", async () => {
        const { address, received } = startServer();
        const message = await failure(login(address, "Encrypt=false;Connection Timeout=<int>"));
        expect(message).toBe(
            'Error: Database connection/query failed: Invalid value for connection string key "connection timeout": "<int>" is not a number.'
        );
        expect(message).not.toContain("s3cret");
        expect(received).toEqual([]);
    });
});
