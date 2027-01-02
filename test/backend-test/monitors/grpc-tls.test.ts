import fs from "node:fs";
import path from "node:path";
import grpc from "@grpc/grpc-js";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { grpcTarget } from "@/../test/grpc-target";
import { asClass } from "@/../test/prepared-checks";
import { UP } from "@/constants";
import { grpcKeywordCheck } from "@/server/monitor-types/grpc";
import { inspectRemoteCertificate } from "@/server/tls-cert";

// Valid for localhost, 127.0.0.1 and ::1.
const fixtures = path.join(import.meta.dirname, "../../integration-test/contracts/fixtures");
const cert = fs.readFileSync(path.join(fixtures, "address.crt"));
const key = fs.readFileSync(path.join(fixtures, "address.key"));

const { createSsl } = grpc.credentials;
let trusted: Buffer | null = cert;
const trust = spyOn(grpc.credentials, "createSsl").mockImplementation(() => createSsl(trusted));

const targets: Array<{ stop(): void }> = [];
async function listen(host: string) {
    const credentials = grpc.ServerCredentials.createSsl(null, [{ private_key: key, cert_chain: cert }]);
    const answer = Buffer.from([0x0a, 2, 0x6f, 0x6b]);
    const target = await grpcTarget("/raw.Raw/Send", (_request, reply) => reply(null, answer), { host, credentials });
    targets.push(target);
    return target.port;
}

let ports: Record<"127.0.0.1" | "127.0.0.2" | "[::1]", number>;
beforeAll(async () => {
    const [first, second, third] = await Promise.all([listen("127.0.0.1"), listen("127.0.0.2"), listen("[::1]")]);
    ports = { "127.0.0.1": first, "127.0.0.2": second, "[::1]": third };
});
afterAll(() => {
    trust.mockRestore();
    for (const target of targets) {
        target.stop();
    }
});

/** The error text of a check that must fail. */
const refusal = (grpcUrl: string) => check(grpcUrl).then(() => "up", String);

async function check(grpcUrl: string) {
    const heartbeat = { msg: "", status: 0 };
    await asClass(grpcKeywordCheck).check(
        {
            grpcUrl,
            grpcProtobuf: `syntax = "proto3"; package raw; message Request {} message Reply { string text = 1; }
                service Raw { rpc Send (Request) returns (Reply); }`,
            grpcServiceName: "raw.Raw",
            grpcMethod: "send",
            grpcBody: "{}",
            keyword: "ok",
            grpcEnableTls: true,
            timeout: 5,
        },
        heartbeat
    );
    return heartbeat.status;
}

test("a server is checked by its IPv4 address, IPv6 address and name", async () => {
    expect(await check(`127.0.0.1:${ports["127.0.0.1"]}`)).toBe(UP);
    expect(await check(`[::1]:${ports["[::1]"]}`)).toBe(UP);
    expect(await check(`localhost:${ports["127.0.0.1"]}`)).toBe(UP);
});

/** The first TLS record of a connection. Its header ends with the length of the rest. */
const isCompleteRecord = (bytes: Buffer) => bytes.length >= 5 && bytes.length >= 5 + bytes.readUInt16BE(3);

test("the name of a server is sent in the TLS handshake, and its address is not", async () => {
    const greetings: Array<string> = [];
    // Closes the connection after the first record, which has the server name in plain text.
    const listener = Bun.listen<{ received: Buffer }>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open(socket) {
                socket.data = { received: Buffer.alloc(0) };
            },
            data(socket, chunk) {
                socket.data.received = Buffer.concat([socket.data.received, chunk]);
                if (isCompleteRecord(socket.data.received)) {
                    greetings.push(socket.data.received.toString("latin1"));
                    socket.end();
                }
            },
        },
    });
    try {
        for (const [host, isSent] of [
            ["localhost", true],
            ["127.0.0.1", false],
        ] as const) {
            greetings.length = 0;
            expect(await refusal(`${host}:${listener.port}`)).toContain("UNAVAILABLE");
            expect(greetings.length).toBeGreaterThan(0);
            expect(greetings.map((greeting) => greeting.includes(host))).toEqual(greetings.map(() => isSent));
        }
    } finally {
        listener.stop(true);
    }
});

test("a certificate for another address is refused", async () => {
    expect(await refusal(`127.0.0.2:${ports["127.0.0.2"]}`)).toContain("IP: 127.0.0.2 is not in the cert's list");
});

test("a certificate that is not trusted is refused, also for an address", async () => {
    trusted = null;
    try {
        expect(await refusal(`127.0.0.1:${ports["127.0.0.1"]}`)).toContain("certificate");
    } finally {
        trusted = cert;
    }
});

test("the certificate of a site given by its address is read", async () => {
    for (const [host, hostname] of [
        ["127.0.0.1", "127.0.0.1"],
        ["::1", "[::1]"],
    ]) {
        const site = Bun.serve({ hostname: host, port: 0, tls: { cert, key }, fetch: () => new Response("ok") });
        const inspected = await Effect.runPromise(inspectRemoteCertificate(hostname, site.port, 2000));
        await site.stop(true);
        expect(inspected).toMatchObject({ certInfo: { subject: { CN: "address-stub.test" } } });
    }
});
