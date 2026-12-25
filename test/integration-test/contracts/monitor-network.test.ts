import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import dgram from "node:dgram";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { checkOnce, DOWN, PATIENT, everythingShown, refusedPort, StandIn, UP, withoutTime } from "./monitor-checks";

setDefaultTimeout(60_000);

const password = "s3cret-Passw0rd";

let server: ContractServer;
let client: Client;
/** Every result of every check, for the search for a password. */
const shown: Array<unknown> = [];

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

async function check(values: Fields) {
    const result = await checkOnce(client, { timeout: PATIENT, ...values });
    shown.push(result);
    return result;
}

/** A check that is expected to be down, with its message without the port. */
async function down(port: number, values: Fields) {
    const result = await check(values);
    expect(result.status).toBe(DOWN);
    return result.msg.replaceAll(String(port), "<port>");
}

function httpAt(port: number) {
    return { type: "http", url: `http://127.0.0.1:${port}/`, accepted_statuscodes: ["200-299"] };
}

function webSocketAt(url: string) {
    return { type: "websocket-upgrade", url, accepted_statuscodes: ["1000"] };
}

/** Adds a Docker host for a daemon on this port, and returns its ID. */
async function dockerHostAt(port: number) {
    const host = { name: `host ${port}`, dockerType: "tcp", dockerDaemon: `tcp://127.0.0.1:${port}` };
    return number(record(await client.request("addDockerHost", host, null)).id);
}

test("http: refused, silent, not HTTP and a refused login", async () => {
    using silent = new StandIn();
    using wrong = new StandIn({ data: (socket) => void socket.end("SSH-2.0-OpenSSH_9.6\r\n") });
    using guarded = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("no", { status: 401 }) });
    const refused = refusedPort();
    expect(await down(refused, httpAt(refused))).toMatchSnapshot("refused");
    expect(withoutTime(await down(silent.port, { ...httpAt(silent.port), timeout: 2 }))).toMatchSnapshot("silent");
    expect(await down(wrong.port, httpAt(wrong.port))).toMatchSnapshot("not HTTP");
    const port = guarded.port ?? 0;
    for (const [name, login] of [
        ["basic", { authMethod: "basic", basic_auth_user: "user", basic_auth_pass: password }],
        ["bearer", { authMethod: "bearer", bearer_token: password }],
    ] as const) {
        expect(await down(port, { ...httpAt(port), ...login })).toMatchSnapshot(name);
    }
    expect(await silent.allClosed()).toBe(true);
    expect(await wrong.allClosed()).toBe(true);
});

test("websocket-upgrade: up, refused, silent, not a WebSocket and a refused login", async () => {
    using target = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, self) => {
            if (new URL(request.url).pathname === "/open" && self.upgrade(request, { data: undefined })) {
                return undefined;
            }
            return new Response("no", { status: new URL(request.url).pathname === "/plain" ? 200 : 401 });
        },
        websocket: { message() {} },
    });
    using silent = new StandIn();
    const port = target.port ?? 0;
    expect(await check(webSocketAt(`ws://127.0.0.1:${port}/open`))).toEqual({ status: UP, msg: "1000 - OK" });
    const refused = refusedPort();
    expect(await down(refused, webSocketAt(`ws://127.0.0.1:${refused}/`))).toMatchSnapshot("refused");
    expect(await down(silent.port, { ...webSocketAt(`ws://127.0.0.1:${silent.port}/`), timeout: 2 })).toMatchSnapshot(
        "silent"
    );
    expect(await down(port, webSocketAt(`ws://127.0.0.1:${port}/plain`))).toMatchSnapshot("not a WebSocket");
    const login = { authMethod: "basic", basic_auth_user: "user", basic_auth_pass: password };
    expect(await down(port, { ...webSocketAt(`ws://127.0.0.1:${port}/guarded`), ...login })).toMatchSnapshot("login");
    expect(await silent.allClosed()).toBe(true);
});

test("docker: the states of a container, and a daemon that cannot be reached or says nothing", async () => {
    const states = new Map<string, Fields>([
        ["healthy", { Running: true, Health: { Status: "healthy" } }],
        ["unhealthy", { Running: true, Health: { Status: "unhealthy" } }],
        ["starting", { Running: true, Health: { Status: "starting" } }],
        ["restarting", { Running: true, Restarting: true }],
        ["paused", { Running: true, Paused: true }],
        ["exited", { Running: false, Status: "exited" }],
        ["unchecked", { Running: true, Status: "running" }],
    ]);
    using daemon = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
            const state = states.get(new URL(request.url).pathname.split("/")[2] ?? "");
            return state
                ? Response.json({ State: state })
                : Response.json({ message: "No such container" }, { status: 404 });
        },
    });
    using silent = new StandIn();
    const docker_host = await dockerHostAt(daemon.port ?? 0);
    for (const name of [...states.keys(), "missing"]) {
        expect(await check({ type: "docker", docker_container: name, docker_host })).toMatchSnapshot(name);
    }
    for (const [name, port] of [
        ["refused", refusedPort()],
        ["silent", silent.port],
    ] as const) {
        const values = { type: "docker", docker_container: "healthy", docker_host: await dockerHostAt(port) };
        const msg = await down(port, { ...values, ...(name === "silent" && { timeout: 2 }) });
        expect(withoutTime(msg)).toMatchSnapshot(name);
    }
    expect(await silent.allClosed()).toBe(true);
});

/** The request with the type of a response, and with the number 7 where it has no value. */
function snmpAnswer(request: Buffer): Buffer {
    const tag = request.readUInt8(0);
    const short = request.readUInt8(1) < 0x80;
    const header = short ? 2 : 2 + (request.readUInt8(1) & 0x7f);
    const length = short ? request.readUInt8(1) : request.readUIntBE(2, header - 2);
    let body = request.subarray(header, header + length);
    // Sequences and the PDU hold more values.
    if (tag === 0x30 || tag === 0xa0) {
        const parts: Array<Buffer> = [];
        while (body.length > 0) {
            const next = body.readUInt8(1) < 0x80 ? 2 : 2 + (body.readUInt8(1) & 0x7f);
            const size = next === 2 ? body.readUInt8(1) : body.readUIntBE(2, next - 2);
            parts.push(snmpAnswer(body.subarray(0, next + size)));
            body = body.subarray(next + size);
        }
        body = Buffer.concat(parts);
    } else if (tag === 0x05) {
        return Buffer.from([0x02, 0x01, 0x07]);
    }
    return Buffer.concat([Buffer.from([tag === 0xa0 ? 0xa2 : tag, 0x82, body.length >> 8, body.length & 0xff]), body]);
}

test("snmp: a value that passes the query or not, the community and an agent that says nothing", async () => {
    const agent = dgram.createSocket("udp4");
    agent.on("message", (request, sender) => {
        // Like a real agent, it says nothing to a community that it does not know.
        if (request.includes(password)) {
            agent.send(snmpAnswer(request), sender.port, sender.address);
        }
    });
    await new Promise<void>((resolve) => {
        agent.bind(0, "127.0.0.1", resolve);
    });
    const snmp = (values: Fields) =>
        check({
            type: "snmp",
            hostname: "127.0.0.1",
            port: agent.address().port,
            snmpVersion: "2c",
            radiusPassword: password,
            snmpOid: "1.3.6.1.2.1.1.3.0",
            jsonPath: "$",
            jsonPathOperator: "==",
            expectedValue: "7",
            ...values,
        });
    try {
        const up = await snmp({});
        expect(up.status).toBe(UP);
        expect(up.msg).toMatchSnapshot("up");
        for (const [name, values] of [
            ["another value", { expectedValue: "8" }],
            ["another community", { radiusPassword: "public", timeout: 2 }],
            ["SNMPv3 without a username", { snmpVersion: "3" }],
        ] as const) {
            const result = await snmp(values);
            expect(result.status).toBe(DOWN);
            expect(result.msg).toMatchSnapshot(name);
        }
    } finally {
        agent.close();
    }
});

test("no password is in a heartbeat or in the output of the server", () => {
    const all = everythingShown(server, shown);
    expect(all).not.toContain(password);
    expect(all).not.toContain(btoa(`user:${password}`));
});
