import { snmpType } from "@/../test/socket-checks";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import dgram from "node:dgram";
import { once } from "node:events";
import { createRequire } from "node:module";
import { UP } from "@/constants";

type User = { name: string; level: number; authProtocol?: string; authKey?: string };
type Heartbeat = { status?: number; msg?: string };
type Provider = { name: string; type: number; oid: string; scalarType: number; maxAccess: number };
type AgentOptions = {
    dgramModule: { createSocket(): Pick<dgram.Socket, "on" | "send"> & { bind(): void; close(): void } };
};
type Agent = {
    getAuthorizer(): { addUser(user: User): void; addCommunity(community: string): void };
    getMib(): { setScalarValue(name: string, value: number): void };
    registerProvider(provider: Provider): void;
    close(): void;
};

const snmp: {
    createAgent(options: AgentOptions, callback: (error: unknown) => void): Agent;
    AuthProtocols: { sha: string };
    MaxAccess: Record<string, number>;
    MibProviderType: { Scalar: number };
    ObjectType: { Integer: number };
    SecurityLevel: { noAuthNoPriv: number; authNoPriv: number };
} = createRequire(import.meta.url)("net-snmp");

const oid = "1.3.6.1.4.1.8072.9999.1";
const { noAuthNoPriv, authNoPriv } = snmp.SecurityLevel;
const authentication = { level: authNoPriv, authProtocol: snmp.AuthProtocols.sha, authKey: "auth-password" };

let agent: Agent;
let port: number;

beforeAll(async () => {
    const socket = dgram.createSocket("udp4");
    const listening = once(socket, "listening");
    // The library cannot ask for a free port.
    const bind = () => socket.bind(0, "127.0.0.1");
    const listener = {
        bind,
        on: socket.on.bind(socket),
        send: socket.send.bind(socket),
        close: () => {
            socket.close();
        },
    };
    agent = snmp.createAgent({ dgramModule: { createSocket: () => listener } }, () => {});
    await listening;
    ({ port } = socket.address());

    agent.registerProvider({
        name: "answer",
        type: snmp.MibProviderType.Scalar,
        oid,
        scalarType: snmp.ObjectType.Integer,
        maxAccess: snmp.MaxAccess["read-only"],
    });
    agent.getMib().setScalarValue("answer", 42);
    const authorizer = agent.getAuthorizer();
    authorizer.addCommunity("public");
    authorizer.addUser({ name: "reader", level: noAuthNoPriv });
    authorizer.addUser({ name: "authenticated", ...authentication });
    // Unlike a real agent, this one lets an empty name in, unless a user of that name has to authenticate.
    authorizer.addUser({ name: "", ...authentication });
});

afterAll(() => agent.close());

type Login = { snmpVersion: string; radiusPassword?: string; snmp_v3_username?: string };

async function check(login: Login) {
    const heartbeat: Heartbeat = {};
    const monitor = {
        type: "snmp",
        hostname: "127.0.0.1",
        port,
        timeout: 2,
        maxretries: 0,
        snmpOid: `${oid}.0`,
        jsonPath: "$",
        jsonPathOperator: "==",
        expectedValue: "42",
        ...login,
    };
    await snmpType().check(monitor, heartbeat, {});
    return heartbeat;
}

describe("SNMP monitor", () => {
    test.each([
        ["v1 with a community", { snmpVersion: "1", radiusPassword: "public" }],
        ["v2c with a community", { snmpVersion: "2c", radiusPassword: "public" }],
        ["v3 with a user", { snmpVersion: "3", snmp_v3_username: "reader" }],
    ])("reads a value over %s", async (_name, login) => {
        expect(await check(login)).toEqual({ status: UP, msg: "JSON query passes (comparing 42 == 42)" });
    });

    test.each([
        ["an unknown user", "stranger", "Unknown User Name"],
        ["a user that has to authenticate", "authenticated", "Wrong Digest"],
        ["no user", "", "SNMPv3 username is required"],
    ])("fails over v3 with %s", async (_name, user, message) => {
        const failure = await check({ snmpVersion: "3", snmp_v3_username: user }).catch((error: unknown) => error);
        expect(String(failure)).toContain(message);
    });

    test("hides the community in the message of an up check", async () => {
        // The query gives the community, as an agent can repeat what it was sent.
        const community = "public-community-42";
        agent.getAuthorizer().addCommunity(community);
        const heartbeat: Heartbeat = {};
        await snmpType().check(
            {
                hostname: "127.0.0.1",
                port,
                timeout: 2,
                maxretries: 0,
                snmpVersion: "2c",
                radiusPassword: community,
                snmpOid: `${oid}.0`,
                jsonPath: `"${community}"`,
                jsonPathOperator: "==",
                expectedValue: community,
            },
            heartbeat
        );
        expect(heartbeat.status).toBe(UP);
        expect(heartbeat.msg).not.toContain(community);
    });
});
