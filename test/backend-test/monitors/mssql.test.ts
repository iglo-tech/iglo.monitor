import { afterEach, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { UP } from "@/constants";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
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
            // Before its first query the client sends the settings of the connection, and a query to test it.
            const isSetup = ["set ansi_nulls on", "SELECT 1;"].some((text) => message.body.includes(ucs2(text)));
            const body = message.type === packetType.login ? login : answer;
            socket.write(packet(packetType.reply, isSetup ? done() : body));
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

    test("shows the code instead of a text with a private value", async () => {
        const { address } = startServer({ login: serverError(18_456, "Refused: s3cret") });
        expect(await failure(login(address))).toBe(
            "Error: Database connection/query failed: Connection failed (ELOGIN)"
        );
    });

    test("a condition that is not met hides a private value in the result", async () => {
        const { address } = startServer({ answer: result([""], ["s3cret"]) });
        const condition = { type: "expression", andOr: "and", variable: "result", operator: "equals", value: "7" };
        const monitor = {
            databaseConnectionString: login(address),
            conditions: JSON.stringify([condition]),
            timeout: 5,
        };
        const caught: unknown = await new MssqlMonitorType().check(monitor, {}, {}).then(
            () => undefined,
            (error_: unknown) => error_
        );
        expect(describeConnectionError(caught, secretsOfMonitor(monitor))).toBe(
            "Query result did not meet the specified conditions ([hidden])"
        );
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
        const message =
            "Error: Database connection/query failed: The server does not offer TLS, but the connection must be " +
            "encrypted, which is the default. Only if the server really has no TLS, set Encrypt=false in the connection string.";
        expect(await failure(login(address, ""))).toBe(message);
        expect(await failure(login(address, "Encrypt=true;TrustServerCertificate=true"))).toBe(message);
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address))).toMatchObject({ status: UP });
    });

    test.each(["Connection Timeout", "Packet Size", "Max Pool Size"])(
        "refuses a %s that is not a number, without showing the value",
        async (option) => {
            const { address, received } = startServer();
            for (const value of [
                "<int>",
                "Password=s3cret",
                '"a\n1;s3cret"',
                "s3cret did not meet the specified conditions",
            ]) {
                const message = await failure(login(address, `Encrypt=false;${option}=${value}`));
                expect(message).toBe(
                    `Error: Database connection/query failed: The option "${option}" of the connection string must be a number. Correct it or remove it.`
                );
            }
            expect(received).toEqual([]);
        }
    );

    test.each([
        ["a numeric timeout", "Encrypt=false;Connection Timeout=30"],
        ["an empty timeout", "Encrypt=false;Connection Timeout="],
        ["a packet size and pool sizes", "Encrypt=no;Packet Size=4096;Max Pool Size=3;Min Pool Size=0"],
        ["an application name and intent", "Encrypt=false;Application Name=status page;ApplicationIntent=ReadOnly"],
        ["Trusted_Connection next to a login", "Encrypt=false;Trusted_Connection=yes"],
    ])("accepts %s", async (_name, options) => {
        const { address, received } = startServer();
        expect(await check(login(address, options))).toMatchObject({ status: UP, msg: "Rows: 1" });
        expect(received.find(({ type }) => type === packetType.login)?.body.includes(ucs2("user"))).toBe(true);
    });

    test.each([
        ["tcp: before the server", "Server=tcp:127.0.0.1,PORT;Uid=user;Pwd=s3cret", false],
        [
            "the names of other clients",
            "Data Source=127.0.0.1,PORT;Initial Catalog=shop;User Id=user;Password=s3cret",
            false,
        ],
        ["spaces around names and values", "server = 127.0.0.1,PORT ; user id = user ; password = 's3;cret'", false],
        ["a Windows domain before the user", String.raw`Server=127.0.0.1,PORT;User Id=CORP\user;Password=s3cret`, true],
    ])("accepts %s", async (_name, connectionString, windowsLogin) => {
        const { address, received } = startServer();
        const port = address.split(",")[1] ?? "";
        const message = await check(`${connectionString.replace("PORT", port)};Encrypt=false`);
        expect(message).toMatchObject({ status: UP, msg: "Rows: 1" });
        const sent = received.find(({ type }) => type === packetType.login)?.body;
        expect(sent?.includes("NTLMSSP")).toBe(windowsLogin);
        expect(sent?.includes(ucs2("user"))).toBe(!windowsLogin);
    });

    test.each([
        ["TrustServerCertificate", "true or false"],
        ["MultiSubnetFailover", "true or false"],
        ["UseUTC", "true or false"],
        ["Encrypt", "true, false or strict"],
    ])("refuses an unknown value of %s, without showing it", async (option, allowed) => {
        const { address, received } = startServer({ mode: encryption.on });
        for (const value of ["<Yes/No>", "<true/false>", "off", "flase", "s3cret"]) {
            expect(await failure(login(address, `${option}=${value}`))).toBe(
                `Error: Database connection/query failed: The option "${option}" of the connection string must be ${allowed}.`
            );
        }
        expect(received).toEqual([]);
    });

    test.each(["Encrypt=Mandatory", "Encrypt=TRUE", "Encrypt=", ""])("encrypts with %p", async (options) => {
        const { address, received } = startServer({ mode: encryption.on });
        expect(await failure(login(address, options))).toContain("set TrustServerCertificate=true");
        expect(received.some(({ type }) => type === packetType.login)).toBe(false);
        expect(await check(login(address, `${options};TrustServerCertificate=true`))).toMatchObject({ status: UP });
    });

    test.each(["Encrypt=False", "Encrypt=optional"])("does not ask for encryption with %s", async (options) => {
        const { address } = startServer();
        expect(await check(login(address, options))).toMatchObject({ status: UP });
    });

    test("names Encrypt when strict encryption fails", async () => {
        using server = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                data(socket) {
                    socket.end("this is not TLS");
                },
            },
        });
        const message = await failure(login(`127.0.0.1,${server.port}`, "Encrypt=strict;TrustServerCertificate=true"));
        expect(message).toContain("The connection string sets Encrypt=strict");
        expect(message).toContain("Encrypt=true works with every server that has TLS.");
    });

    test.each([
        "127.0.0.1,abc",
        "127.0.0.1,<port>",
        "tcp:127.0.0.1,0",
        "127.0.0.1,65536",
        "127.0.0.1,-1",
        "127.0.0.1,14x33",
        "127.0.0.1,",
        "127.0.0.1,bad\\",
    ])("refuses the port of %s", async (server) => {
        expect(await failure(login(server))).toBe(
            'Error: Database connection/query failed: The port after the comma in the option "Server" must be a number from 1 to 65535.'
        );
    });

    test.each([
        ["Encrypt", " strict ", "true, false or strict"],
        ["Encrypt", " false ", "true, false or strict"],
        ["Encrypt", " optional ", "true, false or strict"],
        ["TrustServerCertificate", " off ", "true or false"],
    ])("refuses %s with the quoted value %p, which the client reads as true", async (option, value, allowed) => {
        const { address, received } = startServer({ mode: encryption.on });
        for (const quoted of [`"${value}"`, `'${value}'`, `{${value}}`]) {
            expect(await failure(login(address, `${option}=${quoted}`))).toBe(
                `Error: Database connection/query failed: The option "${option}" of the connection string must be ${allowed}.`
            );
        }
        expect(received).toEqual([]);
    });

    test.each([
        "Data Source=ADDRESS;Server=other,bad",
        "Server=other,bad;Data Source=ADDRESS",
        "Address=ADDRESS;Server=other,bad",
        "Server=ADDRESS;Connection Timeout=10;Timeout=bad",
        "Server=ADDRESS;Timeout=bad;Connect Timeout=10",
        "Server=ADDRESS;Timeout=bad;Connection Timeout=",
        "Server=other,bad;Server=ADDRESS",
    ])("ignores a value that the client does not use in %s", async (options) => {
        const { address } = startServer();
        const connectionString = `${options.replace("ADDRESS", address)};User Id=user;Password=s3cret;Encrypt=false`;
        expect(await check(connectionString)).toMatchObject({ status: UP });
    });

    test.each([
        ["Data Source=127.0.0.1,bad;Server=127.0.0.1,1433", 'The port after the comma in the option "Data Source"'],
        ["Server=127.0.0.1,bad;Network Address=127.0.0.1,1433", 'The port after the comma in the option "Server"'],
        ["Server=127.0.0.1,1433;Timeout=10;Connect Timeout=bad", 'The option "Connect Timeout"'],
    ])("names the option that the client uses in %s", async (connectionString, message) => {
        expect(await failure(connectionString)).toContain(message);
    });

    test("shows the error of a query about certificates as it is", async () => {
        const text = "The signing certificate has expired. Server did not negotiate encryption";
        const { address } = startServer({ answer: serverError(50_000, text), mode: encryption.on });
        const message = `Error: Database connection/query failed: ${text}`;
        expect(await failure(login(address, "TrustServerCertificate=true"))).toBe(message);
        const refused = startServer({ login: serverError(18_456, text) });
        expect(await failure(login(refused.address))).toBe(message);
    });

    test("reports a login reply that it cannot read", async () => {
        const { address } = startServer({ login: Buffer.from([1, 2, 3]) });
        expect(await failure(login(address))).toContain("Database connection/query failed: ");
    });

    test.each(["true", "yes", "1"])("skips the certificate check with TrustServerCertificate=%s", async (value) => {
        const { address } = startServer({ mode: encryption.on });
        expect(await check(login(address, `TrustServerCertificate=${value}`))).toMatchObject({ status: UP });
    });

    test.each(["false", "no", "0"])("checks the certificate with TrustServerCertificate=%s", async (value) => {
        const { address } = startServer({ mode: encryption.on });
        expect(await failure(login(address, `TrustServerCertificate=${value}`))).toMatch(/certificate/);
    });
});
