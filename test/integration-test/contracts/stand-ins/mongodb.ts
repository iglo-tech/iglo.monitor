/** A MongoDB server that is as much of one as a monitor needs. */
import net from "node:net";
import tls from "node:tls";
import { BSON } from "mongodb";
import type { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

const OP_REPLY = 1;
const OP_QUERY = 2004;
const OP_MSG = 2013;

const servers: Array<net.Server> = [];
export const sockets = new Set<net.Socket>();

/** Stops every server that was started. */
export function stopStandIns() {
    for (const socket of sockets) {
        socket.destroy();
    }
    for (const server of servers.splice(0)) {
        server.close();
    }
}

export async function listen(onSocket: (socket: net.Socket) => void, certificate?: typeof stubCertificate) {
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
export async function startServer({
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

export function startProxy(port: number) {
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
