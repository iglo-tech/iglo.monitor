import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { BSON } from "mongodb";
import { UP } from "@/constants";
import { MongodbMonitorType } from "@/server/monitor-types/mongodb";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

const OP_REPLY = 1;
const OP_QUERY = 2004;
const OP_MSG = 2013;

const certificateFile = path.join(import.meta.dirname, "../../integration-test/contracts/fixtures/stub.crt");

const servers: Array<net.Server> = [];
const sockets = new Set<net.Socket>();

afterEach(() => {
    for (const socket of sockets) {
        socket.destroy();
    }
    for (const server of servers.splice(0)) {
        server.close();
    }
});

async function listen(onSocket: (socket: net.Socket) => void, certificate?: typeof stubCertificate) {
    const onConnection = (socket: net.Socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => socket.destroy());
        onSocket(socket);
    };
    const server =
        certificate === undefined ? net.createServer(onConnection) : tls.createServer(certificate, onConnection);
    servers.push(server);
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("The server has no port");
    }
    return address.port;
}

function readCommand(message: Buffer) {
    const isQuery = message.readInt32LE(12) === OP_QUERY;
    // A query has the name of a collection and two numbers before the command.
    const start = isQuery ? message.indexOf(0, 20) + 9 : 21;
    return { isQuery, command: BSON.deserialize(message.subarray(start)) };
}

function encodeReply(requestID: number, isQuery: boolean, reply: BSON.Document) {
    const fields = Buffer.alloc(isQuery ? 20 : 5);
    if (isQuery) {
        fields.writeInt32LE(1, 16);
    }
    const body = Buffer.concat([fields, BSON.serialize(reply)]);
    const header = Buffer.alloc(16);
    [body.length + 16, 1, requestID, isQuery ? OP_REPLY : OP_MSG].forEach((value, index) =>
        header.writeInt32LE(value, index * 4)
    );
    return Buffer.concat([header, body]);
}

type ServerOptions = {
    reply?: BSON.Document;
    /** 8 is MongoDB 4.2, 9 is 4.4. */
    wireVersion?: number;
    helloDelay?: number;
    /** `Infinity` never answers a command. */
    replyDelay?: number;
    /** Answers nothing any more, on any connection, once a command has arrived. */
    freezes?: boolean;
};

/** A server that answers every command of a monitor with `reply`. */
async function startServer({
    reply = { ok: 1 },
    wireVersion = 21,
    helloDelay = 0,
    replyDelay = 0,
    freezes = false,
}: ServerOptions = {}) {
    const commands: Array<BSON.Document> = [];
    const hello = {
        ok: 1,
        isWritablePrimary: true,
        minWireVersion: 0,
        maxWireVersion: wireVersion,
        // Without sessions, the driver has nothing to end when it closes.
        logicalSessionTimeoutMinutes: 30,
    };
    const port = await listen((socket) => {
        let pending = Buffer.alloc(0);
        socket.on("data", (chunk) => {
            pending = Buffer.concat([pending, chunk]);
            while (pending.length >= 16 && pending.length >= pending.readInt32LE(0)) {
                const message = pending.subarray(0, pending.readInt32LE(0));
                pending = pending.subarray(message.length);
                const { isQuery, command } = readCommand(message);
                const isHello = "hello" in command || "ismaster" in command;
                if (!isHello) {
                    commands.push(command);
                }
                const answer = encodeReply(message.readInt32LE(4), isQuery, isHello ? hello : reply);
                const isFrozen = freezes && commands.length > 0;
                const delay = isFrozen ? Infinity : isHello ? helloDelay : replyDelay;
                if (delay === 0) {
                    socket.write(answer);
                } else if (delay < Infinity) {
                    setTimeout(() => socket.destroyed || socket.write(answer), delay);
                }
            }
        });
    });
    return { port, commands };
}

function startProxy(port: number) {
    return listen((socket) => {
        socket.once("data", () => {
            socket.write(Buffer.from([5, 0]));
            socket.once("data", () => {
                const target = net.connect(port, "127.0.0.1", () => {
                    socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                    socket.pipe(target).pipe(socket);
                });
                target.on("error", () => socket.destroy());
            });
        });
    });
}

type Settings = { timeout?: number; databaseQuery?: string; jsonPath?: string; expectedValue?: string };

async function check(connectionString: string, values: Settings = {}) {
    const heartbeat = { status: 0, msg: "" };
    await new MongodbMonitorType().check(
        { databaseConnectionString: connectionString, timeout: 3, ...values },
        heartbeat,
        {}
    );
    return heartbeat;
}

async function failure(...args: Parameters<typeof check>) {
    try {
        await check(...args);
    } catch (error_) {
        return String(error_);
    }
    throw new Error("The check did not fail");
}

describe("MongodbMonitorType with a fake server", () => {
    test("sends a ping to the database of the connection string, with the rest of the timeout as its limit", async () => {
        const { port, commands } = await startServer();
        expect(await check(`mongodb://127.0.0.1:${port}/shop`)).toEqual({
            status: UP,
            msg: "Command executed successfully",
        });
        expect(commands[0]).toMatchObject({ ping: 1, $db: "shop" });
        expect(commands[0]?.maxTimeMS).toBeWithin(1, 3001);
    });

    test("sends the command of the monitor, but not a longer limit", async () => {
        const { port, commands } = await startServer({ reply: { n: 3, ok: 1 } });
        const databaseQuery = '{"count":"orders","query":{"paid":false},"maxTimeMS":60000}';
        const values = { databaseQuery, jsonPath: "n", expectedValue: "3" };
        expect(await check(`mongodb://127.0.0.1:${port}/shop`, values)).toMatchObject({ status: UP });
        expect(Object.keys(commands[0] ?? {})[0]).toBe("count");
        expect(commands[0]).toMatchObject({ count: "orders", query: { paid: false } });
        expect(commands[0]?.maxTimeMS).toBeWithin(1, 3001);
        expect(await failure(`mongodb://127.0.0.1:${port}/shop`, { ...values, expectedValue: "4" })).toContain(
            "value is not equal to expected value, value was: [3]"
        );
    });

    test("shows why the server refuses a command", async () => {
        const reply = { ok: 0, errmsg: "command ping requires authentication", code: 13, codeName: "Unauthorized" };
        const { port } = await startServer({ reply });
        expect(await failure(`mongodb://127.0.0.1:${port}/`)).toContain("command ping requires authentication");
    });

    test("needs MongoDB 4.4 or newer", async () => {
        const [old, supported] = await Promise.all([startServer({ wireVersion: 8 }), startServer({ wireVersion: 9 })]);
        expect(await failure(`mongodb://127.0.0.1:${old.port}/`)).toContain("requires at least 9 (MongoDB 4.4)");
        expect(await check(`mongodb://127.0.0.1:${supported.port}/`)).toMatchObject({ status: UP });
    });

    test.each([
        [
            "useNewUrlParser=true&useUnifiedTopology=true",
            "no longer supports these options: useNewUrlParser, useUnifiedTopology",
        ],
        ["KEEPALIVE=true&s3cretName=s3cret", "no longer supports these options: keepAlive"],
        ["sslValidate=false", "no longer supports these options: sslValidate"],
        ["retryWrites=1&tls=false", "This option must be true or false: retryWrites"],
        ["j=s3cret", "This option must be true or false: journal, j or fsync"],
        ["ssl=yes&directConnection=true", "This option must be true or false: tls or ssl"],
        ["tlsAllowInvalidCertificates=1", "This option must be true or false: tlsAllowInvalidCertificates"],
        ["w=1&w=s3cret", "This option appears more than once: w"],
        ["s3cretName=1", "with supported options only"],
        ["s3cretName=1&s3cretName=2", "with supported options only"],
    ])("names a refused option, but nothing else of the connection string: %s", async (query, reason) => {
        const message = await failure(`mongodb://user:s3cret@s3cret.test/s3cret?${query}`);
        expect(message).toContain(reason);
        expect(message).not.toContain("s3cret");
    });

    test("does not take a part of the password for an option", async () => {
        const message = await failure("mongodb://user:s3cret?useNewUrlParser=1@127.0.0.1:1/shop");
        expect(message).toContain("Special characters in the user name and password must be percent-encoded");
        expect(message).not.toMatch(/s3cret|useNewUrlParser/);
    });

    test.each([
        ["keepAliveInitialDelay=s3cret", "the option keepAliveInitialDelay of the connection string"],
        ["localPort=s3cret-that-is-longer-than-what-an-error-repeats", "the option localPort of the connection string"],
        ["localAddress=s3cret", "the options of the connection string (ERR_INVALID_IP_ADDRESS)"],
        ["tls=true&tlsCAFile=/missing/s3cret.pem", "the options of the connection string (ENOENT)"],
        ["tls=true&tlsCAFile=/missing/s3cret.pem#s3cret", "the options of the connection string (ENOENT)"],
        ["tls=true&tlsCAFile=/missing/s3cret.pem \t", "the options of the connection string (ENOENT)"],
        ["tls=true&TLSCAFILE=/missing/s3%63ret.pem", "the options of the connection string (ENOENT)"],
        ["tls=true&tlsCertificateKeyFile=/missing/s3cret.pem", "the options of the connection string (ENOENT)"],
        ["tls=true&secureProtocol=s3cret", "the options of the connection string (ERR_TLS_INVALID_PROTOCOL_METHOD)"],
        ["proxyHost=s3cret.invalid", "Cannot connect to the server through the proxy ("],
    ])("shows no value of an option that keeps it from connecting: %s", async (query, reason) => {
        const { port } = await startServer();
        const message = await failure(`mongodb://127.0.0.1:${port}/shop?${query}`, { timeout: 1 });
        expect(message).toContain(reason);
        expect(message).not.toMatch(/s3cret|missing/i);
    });

    test.each([
        ["", "connect ECONNREFUSED 127.0.0.1:1"],
        ["localAddress=127.0.0.1", "connect ECONNREFUSED 127.0.0.1:1"],
        ["proxyHost=127.0.0.1&proxyPort=1", "Cannot connect to the server through the proxy (ECONNREFUSED)"],
    ])("shows why the server or the proxy cannot be reached: %s", async (query, reason) => {
        expect(await failure(`mongodb://127.0.0.1:1/shop?${query}`, { timeout: 1 })).toContain(reason);
    });

    test.each([
        ["behind a proxy", "tlsAllowInvalidHostnames=true", "Cannot connect to the server through the proxy (", true],
        [
            "with another server name",
            `servername=s3cret.test&tlsCAFile=${certificateFile}`,
            "Cannot connect with the options of the connection string (ERR_TLS_CERT_ALTNAME_INVALID)",
            false,
        ],
    ])("shows why the certificate of a server %s is refused", async (_case, options, reason, isProxied) => {
        const port = await listen(() => {}, stubCertificate);
        const proxy = isProxied ? `&proxyHost=127.0.0.1&proxyPort=${await startProxy(port)}` : "";
        const message = await failure(`mongodb://127.0.0.1:${port}/shop?tls=true&${options}${proxy}`, { timeout: 1 });
        expect(message).toContain(reason);
        expect(message).toContain("CERT");
        expect(message).not.toContain("s3cret");
    });

    test("counts the time to connect as a part of the timeout", async () => {
        // The answer arrives within the timeout after the command was sent, but not after the check started.
        const { port } = await startServer({ helloDelay: 600, replyDelay: 1650 });
        expect(await failure(`mongodb://127.0.0.1:${port}/shop`, { timeout: 2 })).toContain(
            "MongoDB monitor timed out"
        );
    });

    test.each([
        ["never answers the command", { replyDelay: Infinity }],
        ["is slow to log in and never answers the command", { helloDelay: 900, replyDelay: Infinity }],
        ["freezes", { freezes: true }],
        ["is slow to log in and freezes", { helloDelay: 900, freezes: true }],
    ])(
        "ends in time and disconnects if the server %s",
        async (_case, options) => {
            const { port, commands } = await startServer(options);
            const start = performance.now();
            expect(await failure(`mongodb://127.0.0.1:${port}/shop`, { timeout: 3 })).toContain(
                "MongoDB monitor timed out"
            );
            // Longer if the time to log in does not count (4.8 s), or if the close waits for a frozen server.
            expect(performance.now() - start).toBeWithin(2900, 4500);
            expect(commands[0]).toMatchObject({ ping: 1 });
            const deadline = Date.now() + 3000;
            while (sockets.size > 0 && Date.now() < deadline) {
                await Bun.sleep(20);
            }
            expect(sockets.size).toBe(0);
        },
        15_000
    );

    test.each(["5", "null", "[]", '"ping"'])("needs an object as its command, not %s", async (databaseQuery) => {
        expect(await failure("mongodb://127.0.0.1:1/shop", { databaseQuery })).toContain("must be a JSON object");
    });

    test("connects through a SOCKS proxy", async () => {
        const { port, commands } = await startServer();
        const proxy = await startProxy(port);
        // Nothing resolves this name, so only the proxy can reach the server.
        const address = `mongodb://db.invalid/shop?directConnection=true&proxyHost=127.0.0.1&proxyPort=${proxy}`;
        expect(await check(address)).toMatchObject({ status: UP });
        expect(commands[0]).toMatchObject({ ping: 1 });
    });
});
