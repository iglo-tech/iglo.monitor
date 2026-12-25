import type { Socket } from "bun";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import grpc from "@grpc/grpc-js";
import protoLoader from "@grpc/proto-loader";
import { Aedes } from "aedes";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ContractServer } from "./harness";
import type { Client, Fields } from "./harness";
import {
    checkOnce,
    eventually,
    within,
    DOWN,
    PATIENT,
    expectNoSecret,
    refusedPort,
    StandIn,
    UP,
} from "./monitor-checks";
import { listen, sockets, stopStandIns } from "./stand-ins/mongodb";

setDefaultTimeout(60_000);

const password = "s3cret-Passw0rd";
const wrongPassword = "wr0ng-Passw0rd";

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => {
    stopStandIns();
    return server?.dispose();
});

async function check(values: Fields) {
    const result = await checkOnce(client, { timeout: PATIENT, ...values });
    expectNoSecret(server, result, [password, wrongPassword]);
    return result;
}

const brokers: Array<[string, (port: number) => Fields]> = [
    [
        "mqtt",
        (port) => ({ hostname: "127.0.0.1", port, mqttTopic: "shop", mqttUsername: "user", mqttPassword: password }),
    ],
    [
        "rabbitmq",
        (port) => ({
            rabbitmqNodes: [`http://127.0.0.1:${port}`],
            rabbitmqUsername: "user",
            rabbitmqPassword: password,
        }),
    ],
    ["smtp", (port) => ({ hostname: "127.0.0.1", port, smtpSecurity: "nostarttls" })],
    [
        "kafka-producer",
        (port) => ({
            kafkaProducerBrokers: [`127.0.0.1:${port}`],
            kafkaProducerTopic: "shop",
            kafkaProducerMessage: "hello",
            kafkaProducerSaslOptions: { mechanism: "plain", username: "user", password },
        }),
    ],
];

describe.each(brokers)("%s", (type, settings) => {
    // Some of these brokers only notice another protocol at the timeout.
    const down = async (port: number, timeout = 5) => {
        const result = await check({ type, ...settings(port), timeout });
        expect(result.status).toBe(DOWN);
        return result.msg.replaceAll(String(port), "<port>");
    };

    test("a refused connection is down", async () => {
        expect(await down(refusedPort())).toMatchSnapshot();
    });

    test("a server that never answers is down at the timeout, and the connection is closed", async () => {
        using silent = new StandIn();
        expect(await within(8, () => down(silent.port, 2))).toMatchSnapshot();
        expect(await silent.allClosed()).toBe(true);
    });

    test("an answer of another protocol is down, and the connection is closed", async () => {
        let answered = false;
        const answer = (socket: Socket<undefined>) => {
            socket.end("SSH-2.0-OpenSSH_9.6\r\n");
            answered = true;
        };
        // An SMTP server speaks first.
        using wrong = new StandIn(type === "smtp" ? { open: answer } : { data: answer });
        expect(await down(wrong.port)).toMatchSnapshot();
        expect(answered).toBe(true);
        expect(await wrong.allClosed()).toBe(true);
    });
});

test("smtp: up", async () => {
    using target = new StandIn({
        open: (socket) => void socket.write("220 mail.test ESMTP\r\n"),
        data: (socket, data) => {
            socket.write(data.toString().startsWith("QUIT") ? "221 bye\r\n" : "250 mail.test\r\n");
        },
    });
    expect(await check({ type: "smtp", hostname: "127.0.0.1", port: target.port, smtpSecurity: "nostarttls" })).toEqual(
        {
            status: UP,
            msg: "SMTP connection verifies successfully",
        }
    );
    expect(await target.allClosed()).toBe(true);
});

test("mqtt: the message of a topic decides, and a wrong password is refused", async () => {
    const broker = await Aedes.createBroker();
    broker.authenticate = (_client, username, sent, done) =>
        done(null, username === "user" && sent?.toString() === password);
    await new Promise<void>((resolve) => {
        broker.publish({ cmd: "publish", topic: "shop", payload: "open today", qos: 0, retain: true, dup: false }, () =>
            resolve()
        );
    });
    const sockets = new Set<net.Socket>();
    const listener = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        broker.handle(socket);
    });
    await new Promise<void>((resolve) => {
        listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();
    if (address === null || typeof address === "string") {
        throw new Error("The broker does not listen on a port");
    }
    const { port } = address;
    const mqtt = (values: Fields) =>
        check({
            type: "mqtt",
            hostname: "127.0.0.1",
            port,
            mqttTopic: "shop",
            mqttUsername: "user",
            mqttPassword: password,
            mqttCheckType: "keyword",
            mqttSuccessMessage: "open",
            ...values,
        });
    try {
        expect(await mqtt({})).toEqual({ status: UP, msg: "Topic: shop; Message: open today" });
        for (const [name, values] of [
            ["other text", { mqttSuccessMessage: "closed" }],
            ["no message", { mqttTopic: "other", timeout: 2 }],
            ["wrong password", { mqttPassword: wrongPassword }],
        ] as const) {
            const result = await mqtt(values);
            expect(result.status).toBe(DOWN);
            expect(result.msg).toMatchSnapshot(name);
        }
        const deadline = Date.now() + 5000;
        while (sockets.size > 0 && Date.now() < deadline) {
            await Bun.sleep(20);
        }
        expect(sockets.size).toBe(0);
    } finally {
        listener.close();
        broker.close();
    }
});

test("rabbitmq: healthy, an alarm and a wrong password", async () => {
    using target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
            if (request.headers.get("authorization") !== `Basic ${btoa(`user:${password}`)}`) {
                return Response.json({ error: "not_authorised" }, { status: 401 });
            }
            return new URL(request.url).pathname.startsWith("/alarm/")
                ? Response.json({ status: "failed", reason: "memory alarm" }, { status: 503 })
                : Response.json({ status: "ok" });
        },
    });
    const rabbitmq = (nodePath: string, secret = password) =>
        check({
            type: "rabbitmq",
            rabbitmqNodes: [`http://127.0.0.1:${target.port}${nodePath}`],
            rabbitmqUsername: "user",
            rabbitmqPassword: secret,
        });
    expect(await rabbitmq("")).toEqual({
        status: UP,
        msg: "Node is reachable and there are no alerts in the cluster",
    });
    for (const [name, result] of [
        ["alarm", await rabbitmq("/alarm/")],
        ["wrong password", await rabbitmq("", wrongPassword)],
    ] as const) {
        expect(result.status).toBe(DOWN);
        expect(result.msg.replaceAll(String(target.port), "<port>")).toMatchSnapshot(name);
    }
});

const proto = `
syntax = "proto3";
package test;
service Shop { rpc Echo (Text) returns (Text); }
message Text { string message = 1; }
`;

function isService(
    definition: protoLoader.AnyDefinition
): definition is protoLoader.AnyDefinition & grpc.ServiceDefinition {
    return "Echo" in definition;
}

/**
 * A gRPC server that answers `Echo` with what it was sent: never if that is "mute", after two seconds if it starts with
 * "slow".
 */
async function grpcServer() {
    const muted = Promise.withResolvers<void>();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-proto-"));
    const file = path.join(directory, "shop.proto");
    fs.writeFileSync(file, proto);
    const service = protoLoader.loadSync(file)["test.Shop"];
    fs.rmSync(directory, { recursive: true, force: true });
    if (!service || !isService(service)) {
        throw new Error("The protobuf file has no Shop service");
    }
    const target = new grpc.Server();
    target.addService(service, {
        Echo: (call: { request: { message: string } }, reply: (error: null, value: unknown) => void) => {
            const { message } = call.request;
            if (message === "mute") {
                muted.resolve();
            } else {
                setTimeout(() => reply(null, call.request), message.startsWith("slow") ? 2000 : 0);
            }
        },
    });
    const port = await new Promise<number>((resolve, reject) => {
        target.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, bound) =>
            error ? reject(error) : resolve(bound)
        );
    });
    return { port, muted: muted.promise, stop: () => target.forceShutdown() };
}

function grpcCheck(port: number, values: Fields = {}) {
    return check({
        type: "grpc-keyword",
        grpcUrl: `127.0.0.1:${port}`,
        grpcProtobuf: proto,
        grpcServiceName: "test.Shop",
        grpcMethod: "echo",
        grpcBody: '{"message":"open today"}',
        keyword: "open",
        ...values,
    });
}

/** The message of a check that is expected to be down, without the port. */
async function grpcDown(port: number, values: Fields = {}) {
    const result = await grpcCheck(port, values);
    expect(result.status).toBe(DOWN);
    return result.msg.replaceAll(String(port), "<port>");
}

test("grpc-keyword: a check that ends does not take the connection of another one to the same target", async () => {
    const target = await grpcServer();
    try {
        // The first one opens the connection, and gives up while the second one waits for its answer.
        const first = grpcCheck(target.port, { grpcBody: '{"message":"mute"}', timeout: 1 });
        await target.muted;
        const second = grpcCheck(target.port, { grpcBody: '{"message":"slow open"}', timeout: 5 });
        expect((await first).status).toBe(DOWN);
        expect((await second).status).toBe(UP);
    } finally {
        target.stop();
    }
});

test("grpc-keyword: a keyword in the answer, and a server that cannot be reached or says nothing", async () => {
    const target = await grpcServer();
    using silent = new StandIn();
    try {
        let connections = 0;
        const proxy = await listen((socket) => {
            connections += 1;
            const upstream = net.connect(target.port, "127.0.0.1");
            socket.pipe(upstream).pipe(socket);
            socket.on("close", () => upstream.destroy());
        });
        expect((await grpcCheck(proxy)).status).toBe(UP);
        expect(await eventually(() => sockets.size === 0)).toBe(true);
        expect(connections).toBe(1);
        const up = await grpcCheck(target.port);
        expect(up.status).toBe(UP);
        expect(up.msg).toMatchSnapshot("up");
        for (const [name, values] of [
            ["keyword not found", { keyword: "closed" }],
            ["inverted", { invertKeyword: true }],
        ] as const) {
            expect(await grpcDown(target.port, values)).toMatchSnapshot(name);
        }
        // Not one of the protocol, also if the library has a helper of that name.
        for (const grpcMethod of ["missing", "end", "rpcImpl", "constructor"]) {
            expect(await grpcDown(target.port, { grpcMethod })).toBe(`The service has no method ${grpcMethod}`);
        }
        expect(await grpcDown(refusedPort())).toMatchSnapshot("refused");
        // The rest of the text has times that change.
        expect(await grpcDown(silent.port, { timeout: 2 })).toStartWith("4 DEADLINE_EXCEEDED: Deadline exceeded");
        expect(await silent.allClosed(2000)).toBe(true);
    } finally {
        target.stop();
    }
});
