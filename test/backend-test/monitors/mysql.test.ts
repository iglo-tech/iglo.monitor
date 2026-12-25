import { afterEach, describe, expect, test } from "bun:test";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import type { Socket } from "bun";
import { UP } from "@/constants";
import { MysqlMonitorType } from "@/server/monitor-types/mysql";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

const scramble = Buffer.from("abcdefghijklmnopqrst");
const ok = Buffer.from([0, 0, 0, 2, 0, 0, 0]);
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

function error(code: number, message: string) {
    return Buffer.concat([Buffer.from([0xff, code & 0xff, code >>> 8]), Buffer.from(`#28000${message}`)]);
}

/** A result with one text column. */
function rows(...values: Array<string>) {
    const column = Buffer.concat([
        ...["def", "", "", "", "value", ""].map(text),
        Buffer.from([0x0c, 0xff, 0, 0xff, 0, 0, 0, 0xfd, 0, 0, 0, 0, 0]),
    ]);
    return [Buffer.from([1]), column, eof, ...values.map(text), eof];
}

type Reply = Array<Buffer>;
type Login = (packet: Buffer, step: number) => Reply;

const listeners: Array<{ stop: (closeConnections?: boolean) => void }> = [];

afterEach(() => {
    for (const listener of listeners.splice(0)) {
        listener.stop(true);
    }
});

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

function startServer(login: Login, { plugin = "mysql_native_password", result = rows("42") } = {}) {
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
    const plain = Bun.listen<Session>({
        ...local,
        socket: {
            open(socket) {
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
                (await socket.data.tunnel)?.end();
            },
        },
    });
    listeners.push(plain, secure);
    return { address: `127.0.0.1:${plain.port}`, received };
}

async function check(
    connectionString: string,
    values: { radiusPassword?: string; databaseQuery?: string; conditions?: string } = {}
) {
    const heartbeat = { status: 0, msg: "" };
    const monitor = { databaseConnectionString: connectionString, conditions: "[]", timeout: 5, ...values };
    await new MysqlMonitorType().check(monitor, heartbeat, {});
    return heartbeat;
}

/** The message of the error that a check ends with. */
async function failure(...args: Parameters<typeof check>) {
    try {
        await check(...args);
    } catch (error_) {
        return String(error_);
    }
    throw new Error("The check did not fail");
}

const accept: Login = () => [ok];

const condition = { type: "expression", andOr: "and", variable: "result", operator: "equals" };

const values = (value: string) => ({
    databaseQuery: "SELECT '?' AS value",
    conditions: JSON.stringify([{ ...condition, value }]),
});

describe("MysqlMonitorType with a fake server", () => {
    test("logs in with the user and database of the connection string, and counts the rows", async () => {
        const { address, received } = startServer(accept, { result: rows("a", "b") });
        expect(await check(`mysql://us%40er:secret@${address}/shop?charset=utf8mb4`)).toMatchObject({
            status: UP,
            msg: "Rows: 2",
        });
        expect(received[0]?.toString("latin1")).toContain("us@er\0");
        expect(received[0]?.toString("latin1")).toContain("shop\0mysql_native_password\0");
        expect(received[1]?.toString()).toEndWith("SELECT 1");
    });

    test("compares a single value with the conditions", async () => {
        const { address, received } = startServer(accept);
        expect(await check(`mysql://user@${address}/`, values("42"))).toMatchObject({ status: UP });
        expect(received[1]?.toString()).toEndWith("SELECT '?' AS value");
        expect(await failure(`mysql://user@${address}/`, values("7"))).toContain(
            "Query result did not meet the specified conditions (42)"
        );
    });

    test("reports the error of a refused login", async () => {
        const { address } = startServer(() => [error(1045, "Access denied for user 'user'")]);
        expect(await failure(`mysql://user:wrong@${address}/`)).toContain(
            "Database connection/query failed: Access denied for user 'user'"
        );
    });

    test.each([
        ["without conditions", {}],
        ["with conditions", values("42")],
    ])("shows why the server cannot be reached, %s", async (_case, settings) => {
        expect(await failure("mysql://user@127.0.0.1:1/", settings)).toContain(
            "Database connection/query failed: connect ECONNREFUSED 127.0.0.1:1"
        );
    });

    test("uses TLS when the connection string asks for it, and verifies the certificate by default", async () => {
        const { address, received } = startServer(accept);
        const login = `mysql://user:secret@${address}/?ssl=`;
        expect(await failure(`${login}{}`)).toMatch(/certificate/);
        // Only the packet that asks for TLS, not the login.
        expect(received.map(({ length }) => length)).toEqual([32]);
        expect(await check(`${login}{"rejectUnauthorized":false}`)).toMatchObject({ status: UP, msg: "Rows: 1" });
    });

    test("asks for the key of the server without TLS only when the connection string allows it", async () => {
        const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
        const pem = Buffer.from(publicKey.export({ type: "spki", format: "pem" }));
        const askForKey = Buffer.from([2]);
        let password = "";
        // The server does not have the password cached: it asks for full authentication, then sends its key.
        const { address, received } = startServer(
            (packet, step) => {
                if (step === 0) {
                    return [Buffer.from([1, 4])];
                }
                if (step === 1) {
                    return packet.equals(askForKey)
                        ? [Buffer.concat([Buffer.from([1]), pem])]
                        : [error(1045, "The client did not ask for the key")];
                }
                const padding = constants.RSA_PKCS1_OAEP_PADDING;
                const masked = privateDecrypt({ key: privateKey, padding }, packet);
                password = Buffer.from(masked.map((byte, index) => byte ^ (scramble[index % 20] ?? 0))).toString();
                return [ok];
            },
            { plugin: "caching_sha2_password" }
        );
        const values = { radiusPassword: "s3cret" };
        const message = await failure(`mysql://user@${address}/`, values);
        expect(message).toContain("The safe way is TLS with a verified certificate");
        expect(message).toContain("docs/operations.md#mysql-logins");
        expect(message).toContain("after a restart of the MySQL server");
        expect(message).not.toContain("s3cret");
        // Only the login packet: neither the request for the key nor a password follows.
        expect(received).toHaveLength(1);
        expect(await check(`mysql://user@${address}/?allowPublicKeyRetrieval=true`, values)).toMatchObject({
            status: UP,
        });
        expect(password).toBe("s3cret\0");
    });

    test.each([
        ["enableCleartextPlugin=1", "The `enableCleartextPlugin` option must be a boolean"],
        ["allowPublicKeyRetrieval=1", "The `allowPublicKeyRetrieval` option must be a boolean"],
        ["maxAllowedPacket=0", "maxAllowedPacket must be a positive integer"],
        [
            "allowPublicKeyRetrieval=true&enableCleartextPlugin=1",
            "The `enableCleartextPlugin` option must be a boolean",
        ],
    ])("names an option with a value that the client refuses: %s", async (option, reason) => {
        expect(await failure(`mysql://user:s3cret@127.0.0.1:1/?${option}`)).toContain(reason);
    });

    test("does not need the key of the server with TLS", async () => {
        const { address, received } = startServer((_packet, step) => [step === 0 ? Buffer.from([1, 4]) : ok], {
            plugin: "caching_sha2_password",
        });
        const login = `mysql://user:s3cret@${address}/?ssl={"rejectUnauthorized":false}`;
        expect(await check(login)).toMatchObject({ status: UP });
        // After the packet that asks for TLS and the login: the password, inside the encrypted connection.
        expect(received[2]?.toString()).toBe("s3cret\0");
    });

    test("sends a clear-text password only when the connection string allows it", async () => {
        const { address, received } = startServer((_packet, step) =>
            step === 0 ? [Buffer.from("\u00femysql_clear_password\0", "latin1")] : [ok]
        );
        const message = await failure(`mysql://user:s3cret@${address}/`);
        expect(message).toContain("mysql_clear_password");
        expect(message).toContain("set the `enableCleartextPlugin` option to `true`");
        expect(message).not.toContain("s3cret");
        expect(received.some((packet) => packet.includes("s3cret"))).toBe(false);
        expect(await check(`mysql://user:s3cret@${address}/?enableCleartextPlugin=true`)).toMatchObject({ status: UP });
        expect(received.some((packet) => packet.equals(Buffer.from("s3cret\0")))).toBe(true);
    });

    test.each([
        ["user:s3cret", "user=s3cret", "user"],
        ["user", "password=s3cret", "password"],
        ["user:s3cret", "host=s3cret.test", "host"],
        ["user:s3cret", "port=1", "port"],
        ["user:s3cret", "database=s3cret", "database"],
        ["", "charset=utf8mb4&password=s3cret&user=s3cret", "user, password"],
    ])("explains that the options of %p with ?%s belong in the address", async (login, query, names) => {
        const { address, received } = startServer(accept);
        const message = await failure(`mysql://${login}@${address}/shop?${query}`);
        expect(message).toBe(
            `Error: Database connection/query failed: The connection string sets ${names} after the "?". ` +
                "Login details, host, port and database belong in the address itself: mysql://host:port/database, with user:password@ before the host"
        );
        expect(message).not.toContain("s3cret");
        expect(received).toEqual([]);
    });
});
