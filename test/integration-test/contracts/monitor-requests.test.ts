/** The mail, RabbitMQ and gRPC monitors: what decides, what is shown, and how long a check may take. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import type { Client, Fields } from "./harness";
import {
    checkBeat,
    checkStored,
    DOWN,
    expectNoSecret,
    PATIENT,
    refusedPort,
    StandIn,
    UP,
    within,
    withoutInternals,
} from "./monitor-checks";
import { stubCertificate } from "./outbound-stub";
import { grpcServer, proto } from "./stand-ins/grpc";
import { listen, stopStandIns } from "./stand-ins/mongodb";

setDefaultTimeout(60_000);

const password = "s3cret-Passw0rd";
/** A monitor keeps the settings of the type that it had before. */
const leftover = { mqttPassword: password };

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => {
    stopStandIns();
    return server?.dispose();
});

const withoutPort = (text: string, ...ports: Array<number>) =>
    ports.reduce((shown, port) => shown.replaceAll(String(port), "<port>"), withoutInternals(text));

/** The message of a check that must be down, and that has no response time. */
async function downWith(values: Fields, ...ports: Array<number>) {
    const { status, msg, ping } = await checkBeat(client, { timeout: PATIENT, ...values });
    expectNoSecret(server, msg, [password]);
    expect({ status, ping }).toEqual({ status: DOWN, ping: null });
    return withoutPort(msg, ...ports);
}

const GREETING = "220 mail.test ESMTP\r\n";

const smtp = (port: number, values: Fields = {}) => ({
    type: "smtp",
    hostname: "127.0.0.1",
    port,
    smtpSecurity: "nostarttls",
    ...values,
});

const at = (port: number, prefix = "") => `http://127.0.0.1:${port}${prefix}`;

describe("smtp", () => {
    interface Mail {
        readonly features?: Array<string>;
        /** The answer to a command, or nothing at all for `null`. */
        readonly answers?: Record<string, string | null>;
    }
    const answerTo = (line: string, { features = [], answers = {} }: Mail) => {
        const [command = ""] = line.trim().split(" ");
        const own = answers[command];
        if (own !== undefined) {
            return own;
        }
        return command === "EHLO"
            ? [...features.map((feature) => `250-${feature}`), "250 mail.test"].join("\r\n")
            : "250 ok";
    };
    const mailServer = (mail: Mail = {}) =>
        new StandIn({
            open: (socket) => void socket.write(GREETING),
            data: (socket, data) => {
                const answer = answerTo(data.toString(), mail);
                if (answer !== null) {
                    socket.write(`${answer}\r\n`);
                }
            },
        });

    test("up has a response time, with TLS from the start too", async () => {
        const port = await listen((socket) => {
            socket.write(GREETING);
            socket.on("data", (data) => void socket.write(`${answerTo(data.toString(), {})}\r\n`));
        }, stubCertificate);
        expect(await checkBeat(client, smtp(port, { smtpSecurity: "secure" }))).toEqual({
            status: UP,
            msg: "SMTP connection verifies successfully",
            ping: expect.any(Number),
        });
    });

    test.each<[string, Mail, Fields]>([
        ["STARTTLS is required and not offered", {}, { smtpSecurity: "starttls" }],
        [
            "STARTTLS is refused",
            { features: ["STARTTLS"], answers: { STARTTLS: "454 TLS not available" } },
            { smtpSecurity: "starttls" },
        ],
        [
            "an offered STARTTLS fails without the setting",
            { features: ["STARTTLS"], answers: { STARTTLS: "454 no" } },
            { smtpSecurity: null },
        ],
        ["the server refuses every greeting", { answers: { EHLO: "550 go away", HELO: "550 go away" } }, {}],
        ["the server wants a login", { features: ["AUTH PLAIN"], answers: { NOOP: "530 login first" } }, {}],
        // Bug #640: the host is the one of an unused setting.
        [
            "the answer has a password of an earlier type",
            { answers: { EHLO: `550 no ${password}`, HELO: `550 no ${password}` } },
            leftover,
        ],
    ])("%s", async (_name, mail, values) => {
        using target = mailServer(mail);
        const result = await checkBeat(client, { timeout: PATIENT, ...smtp(target.port, values) });
        expectNoSecret(server, result, [password]);
        expect({ ...result, ping: result.ping !== null }).toMatchSnapshot();
        expect(await target.allClosed()).toBe(true);
    });

    test("a server that says nothing after its greeting is down in time, and the connection is closed", async () => {
        using target = mailServer({ answers: { EHLO: null } });
        expect(await within(4, () => downWith(smtp(target.port, { timeout: 2 })))).toMatchSnapshot();
        expect(await target.allClosed()).toBe(true);
    });

    test("without a host the check asks this machine", async () => {
        using target = mailServer();
        const { status } = await checkStored(server, client, smtp(target.port), { hostname: null });
        expect(status).toBe(UP);
    });
});

describe("rabbitmq", () => {
    const path = "/api/health/checks/alarms/";
    interface Node {
        readonly status?: number;
        readonly body?: string;
        readonly headers?: Record<string, string>;
    }
    const node = ({ status = 200, body = '{"status":"ok"}', headers = {} }: Node = {}) => {
        const asked: Array<string> = [];
        const site = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                asked.push(new URL(request.url).pathname);
                return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
            },
        });
        return { asked, port: site.port ?? 0, [Symbol.dispose]: () => void site.stop(true) };
    };
    const rabbitmq = (nodes: Array<string>, values: Fields = {}) => ({
        type: "rabbitmq",
        rabbitmqNodes: nodes,
        rabbitmqUsername: "user",
        rabbitmqPassword: password,
        ...values,
    });

    test("the first healthy node is enough, and the nodes after it are not asked", async () => {
        using healthy = node();
        using next = node();
        const nodes = [at(refusedPort()), at(healthy.port, "/rabbit"), at(next.port)];
        expect(await checkBeat(client, rabbitmq(nodes, { timeout: PATIENT }))).toEqual({
            status: UP,
            msg: "One of the 3 nodes is reachable and there are no alerts in the cluster",
            ping: expect.any(Number),
        });
        // The path of a node is kept, with or without a slash at its end.
        expect(healthy.asked).toEqual([`/rabbit${path}`]);
        expect(next.asked).toEqual([]);
    });

    test("the reason of every node is shown", async () => {
        using alarm = node({ status: 503, body: '{"status":"failed","reason":"memory alarm"}' });
        const nodes = [at(refusedPort()), at(alarm.port), "not an address"];
        const columns = { rabbitmq_nodes: JSON.stringify(nodes) };
        const { msg } = await checkStored(server, client, rabbitmq([]), columns);
        expect(withoutPort(msg, refusedPort(), alarm.port)).toMatchSnapshot();
    });

    test("no nodes", async () => {
        expect(await downWith(rabbitmq([]))).toBe("No RabbitMQ nodes configured");
    });

    test.each<[string, Node]>([
        ["a failure of the server", { status: 500, body: "broken" }],
        ["a page that is not there", { status: 404 }],
        ["success without the right code", { status: 204, body: "" }],
        // Bug #639: these three do not say what is wrong.
        ["an alarm without a reason", { status: 503, body: "{}" }],
        ["an alarm that is not JSON", { status: 503, body: "Service Unavailable" }],
        ["an alarm without an answer", { status: 503, body: "null" }],
        [
            "an alarm with the password in its reason",
            { status: 503, body: JSON.stringify({ reason: `bad ${password}` }) },
        ],
        ["a redirect to a port that is closed", { status: 302, headers: { location: at(refusedPort(), "/") } }],
    ])("%s", async (_name, answer) => {
        using target = node(answer);
        expect(await downWith(rabbitmq([at(target.port)]), target.port, refusedPort())).toMatchSnapshot();
    });

    test("a reason with a password of an earlier type is not shown", async () => {
        using target = node({ status: 503, body: JSON.stringify({ reason: `bad ${password}` }) });
        const values = rabbitmq([at(target.port)], { rabbitmqPassword: "other-Passw0rd", ...leftover });
        expect(await downWith(values, target.port)).toMatchSnapshot();
    });

    test("the nodes share the time limit, and every connection is closed", async () => {
        using silent = new StandIn();
        // The head of an answer, without the rest.
        using slow = new StandIn({
            data: (socket) => void socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{"),
        });
        const nodes = [at(silent.port), at(slow.port)];
        const shown = await within(6, () => downWith(rabbitmq(nodes, { timeout: 4 })));
        expect(shown).toBe("All 2 nodes failed because Node 1: Request timed out; Node 2: Request timed out");
        expect(await silent.allClosed()).toBe(true);
        expect(await slow.allClosed()).toBe(true);
    });

    test("stored values: no login, and a node that is a number", async () => {
        using target = node();
        const columns = {
            rabbitmq_nodes: JSON.stringify([5, at(target.port)]),
            rabbitmq_username: null,
            rabbitmq_password: null,
        };
        expect(await checkStored(server, client, rabbitmq([at(target.port)]), columns)).toMatchObject({
            status: UP,
            msg: "One of the 2 nodes is reachable and there are no alerts in the cluster",
        });
        const numbers = { ...columns, rabbitmq_nodes: "[5]" };
        expect(await checkStored(server, client, rabbitmq([]), numbers)).toMatchObject({
            status: DOWN,
            msg: expect.stringMatching(/^All 1 nodes failed because Node 1: ./),
        });
    });
});

describe("grpc-keyword", () => {
    let target: Awaited<ReturnType<typeof grpcServer>>;
    beforeAll(async () => {
        target = await grpcServer();
    });
    afterAll(() => target?.stop());

    const grpc = (values: Fields = {}) => ({
        type: "grpc-keyword",
        grpcUrl: `127.0.0.1:${target.port}`,
        grpcProtobuf: proto,
        grpcServiceName: "test.Shop",
        grpcMethod: "echo",
        grpcBody: '{"message":"open today"}',
        keyword: "open",
        ...values,
    });
    const long = JSON.stringify({ message: "open ".repeat(20) });

    test.each<[string, Fields]>([
        ["the keyword is found", {}],
        ["the keyword is missing", { keyword: "closed" }],
        ["inverted, and the keyword is found", { invertKeyword: true }],
        ["inverted, and the keyword is missing", { invertKeyword: true, keyword: "closed" }],
        ["a long answer without the keyword", { grpcBody: long, keyword: "closed" }],
        ["a long answer with the keyword", { grpcBody: long }],
        ["the server fails", { grpcBody: '{"message":"fail"}' }],
        ["the server fails, inverted", { grpcBody: '{"message":"fail"}', invertKeyword: true, keyword: "closed" }],
        ["the server cancels", { grpcBody: '{"message":"cancel"}', keyword: "cancelled" }],
        ["the server cancels, without the keyword", { grpcBody: '{"message":"cancel"}' }],
        ["the answer has a password of an earlier type", { grpcBody: `{"message":"open ${password}"}`, ...leftover }],
        [
            "the answer has a password of an earlier type and no keyword",
            { grpcBody: `{"message":"${password}"}`, ...leftover },
        ],
        ["a field that the message does not have", { grpcBody: '{"other":"open"}' }],
        ["a body that is not JSON", { grpcBody: "{open" }],
        ["a file that is not protobuf", { grpcProtobuf: "open" }],
        ["a service that is not in the file", { grpcServiceName: "test.Other" }],
        [
            "a service that the server does not have",
            { grpcProtobuf: proto.replace("service Shop", "service Other"), grpcServiceName: "test.Other" },
        ],
        ["TLS with a server that has none", { grpcEnableTls: true, timeout: 4 }],
    ])("%s", async (_name, values) => {
        const result = await checkBeat(client, { timeout: PATIENT, ...grpc(values) });
        expectNoSecret(server, result, [password]);
        // Whether there is a response time.
        const { status, msg, ping } = result;
        expect({ status, msg: withoutPort(msg, target.port), ping: ping !== null }).toMatchSnapshot();
    });

    test("a server that never answers a call is down at the timeout", async () => {
        const values = grpc({ grpcBody: '{"message":"mute"}', timeout: 2 });
        expect(await within(4, () => downWith(values))).toStartWith("4 DEADLINE_EXCEEDED: Deadline exceeded");
    });

    test.each([
        ["keyword", { keyword: null }],
        ["body", { grpc_body: null }],
        ["method", { grpc_method: null }],
        ["service", { grpc_service_name: null }],
        ["file", { grpc_protobuf: null }],
        ["address", { grpc_url: null }],
    ])("no stored %s", async (_name, columns) => {
        const { status, msg, ping } = await checkStored(server, client, grpc({ timeout: 4 }), columns);
        expect({ status, msg: withoutInternals(msg), ping: ping !== null }).toMatchSnapshot();
    });
});
