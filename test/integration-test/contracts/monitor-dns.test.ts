import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import dgram from "node:dgram";
import { ContractServer } from "./harness";
import type { Client, Fields } from "./harness";
import { checkOnce, within, DOWN, PATIENT, UP } from "./monitor-checks";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

const A = 1;
const MX = 15;
const TXT = 16;

const uint16 = (value: number) => Buffer.from([value >> 8, value & 0xff]);
const name = (text: string) =>
    Buffer.concat([
        ...text.split(".").map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
        Buffer.from([0]),
    ]);

const records = new Map<number, Array<Buffer>>([
    [A, [Buffer.from([192, 0, 2, 1]), Buffer.from([192, 0, 2, 2])]],
    [MX, [Buffer.concat([uint16(10), name("mail.test")])]],
    [TXT, [Buffer.concat([Buffer.from([5]), Buffer.from("hello")])]],
]);

/** Answers by the first label of the name: NXDOMAIN, SERVFAIL, nothing at all, or the records of the type. */
function answer(query: Buffer) {
    const first = query.subarray(13, 13 + query.readUInt8(12)).toString();
    if (first === "silent") {
        return undefined;
    }
    let end = 12;
    while (query.readUInt8(end) !== 0) {
        end += query.readUInt8(end) + 1;
    }
    const question = query.subarray(12, end + 5);
    const type = query.readUInt16BE(end + 1);
    const code = { missing: 3, broken: 2 }[first] ?? 0;
    const found = code === 0 && first !== "empty" ? (records.get(type) ?? []) : [];
    return Buffer.concat([
        query.subarray(0, 2),
        uint16(0x81_80 | code),
        uint16(1),
        uint16(found.length),
        uint16(0),
        uint16(0),
        question,
        ...found.map((data) =>
            Buffer.concat([uint16(0xc0_0c), uint16(type), uint16(1), uint16(0), uint16(60), uint16(data.length), data])
        ),
    ]);
}

const resolver = dgram.createSocket("udp4");

beforeAll(async () => {
    resolver.on("message", (query, sender) => {
        const reply = answer(query);
        if (reply) {
            resolver.send(reply, sender.port, sender.address);
        }
    });
    await new Promise<void>((resolve) => {
        resolver.bind(0, "127.0.0.1", resolve);
    });
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(async () => {
    resolver.close();
    await server?.dispose();
});

const check = (hostname: string, values: Fields = {}) =>
    checkOnce(client, {
        type: "dns",
        hostname,
        port: resolver.address().port,
        dns_resolve_server: "127.0.0.1",
        dns_resolve_type: "A",
        timeout: hostname === "silent.test" ? 2 : PATIENT,
        ...values,
    });

test("the records of a name are the message of an up check", async () => {
    expect(await check("up.test")).toEqual({ status: UP, msg: "Records: 192.0.2.1 | 192.0.2.2" });
    expect(await check("up.test", { dns_resolve_type: "MX" })).toEqual({
        status: UP,
        msg: "Hostname: mail.test - Priority: 10",
    });
    expect(await check("up.test", { dns_resolve_type: "TXT" })).toEqual({ status: UP, msg: "Records: hello" });
});

const condition = (value: string) => ({
    conditions: [{ type: "expression", andOr: "and", variable: "record", operator: "equals", value }],
});

test("a condition on the records decides", async () => {
    expect(await check("up.test", condition("192.0.2.2"))).toMatchObject({ status: UP });
    const wrong = await check("up.test", condition("192.0.2.9"));
    expect(wrong.status).toBe(DOWN);
    expect(wrong.msg).toMatchSnapshot();
});

test("no such name, a failing resolver, no records and no answer are down", async () => {
    for (const hostname of ["missing.test", "broken.test", "empty.test", "silent.test"]) {
        const result = await within(8, () => check(hostname));
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot(hostname);
    }
});

test("a resolver that cannot be used is down", async () => {
    // A port that was just in use, so that nothing listens on it.
    const gone = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => {
        gone.bind(0, "127.0.0.1", resolve);
    });
    const { port } = gone.address();
    gone.close();
    for (const values of [{ port }, { dns_resolve_server: "" }]) {
        const result = await check("up.test", values);
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot();
    }
});
