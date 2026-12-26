import { noCertificates } from "@/../test/certificates";
import { snmpType, webSocketType } from "@/../test/socket-checks";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { globalpingCheck, globalpingMonitor } from "@/../test/globalping-check";
import type { GlobalpingValues } from "@/../test/globalping-check";
import { grpcTarget } from "@/../test/grpc-target";
import { asClass } from "@/../test/prepared-checks";
import net from "node:net";
import { parse } from "@tediousjs/connection-string";
import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import {
    checkedText,
    CheckError,
    checkError,
    describeConnectionError,
    Excerpt,
    hostOf,
    secretsOfAddress,
    secretsOfMonitor,
    SENSITIVE_SETTINGS,
} from "@/server/connection-error";
import { DockerHost } from "@/server/docker";
import { request } from "@/server/http-client";
import { checkHttpMonitor } from "@/server/monitor-http";
import { grpcKeywordCheck } from "@/server/monitor-types/grpc";
import { kafkaProducerCheck } from "@/server/monitor-types/kafka-producer";
import { mongodbCheck } from "@/server/monitor-types/mongodb";
import { mqttCheck } from "@/server/monitor-types/mqtt";
import { mssqlCheck } from "@/server/monitor-types/mssql";
import { mysqlCheck } from "@/server/monitor-types/mysql";
import { oracledbCheck } from "@/server/monitor-types/oracledb";
import { postgresCheck } from "@/server/monitor-types/postgres";
import { rabbitMqCheck } from "@/server/monitor-types/rabbitmq";
import { RealBrowserMonitorType } from "@/server/monitor-types/real-browser-monitor-type";
import { redisCheck } from "@/server/monitor-types/redis";
import { getOAuthClientCredentialsToken } from "@/server/oauth-client-credentials";

const SECRET = "fixtureSecret7";
const servers: Array<{ close(): void }> = [];
const ports = { redis: 0, postgres: 0, mysql: 0, http: 0, proxy: 0 };

const listen = (answer: (socket: net.Socket) => void) =>
    new Promise<number>((resolve) => {
        const server = net.createServer((socket) => {
            socket.on("error", () => {});
            answer(socket);
        });
        servers.push(server);
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            resolve(typeof address === "object" && address ? address.port : 0);
        });
    });

// The first check with a browser loads this large library, which must not count against the limit of that test.
beforeAll(() => import("playwright-core"), 60_000);

beforeAll(async () => {
    // Each server refuses in its own protocol.
    ports.redis = await listen((socket) =>
        socket.on("data", (chunk) => socket.write(`-WRONGPASS ${chunk.toString().replaceAll(/\s+/g, " ")}\r\n`))
    );
    ports.postgres = await listen((socket) => {
        socket.once("data", () => {
            socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 3]));
            socket.once("data", (chunk) => {
                const body = Buffer.from(
                    `SFATAL\0C28P01\0Mrefused ${chunk.toString("latin1", 5).replaceAll("\0", "")}\0\0`
                );
                const head = Buffer.alloc(5);
                head.write("E");
                head.writeInt32BE(body.length + 4, 1);
                socket.end(Buffer.concat([head, body]));
            });
        });
    });
    ports.mysql = await listen((socket) => {
        const body = Buffer.concat([Buffer.from([0xff, 0x15, 0x04]), Buffer.from(`#28000refused ${SECRET}`)]);
        socket.end(Buffer.concat([Buffer.from([body.length, 0, 0, 0]), body]));
    });
    // Repeats the request in the status line and in the answer.
    ports.proxy = await listen((socket) =>
        socket.on("data", (chunk) => {
            const echo = chunk.toString().replaceAll(/\s+/g, " ");
            socket.end(`HTTP/1.1 407 ${echo}\r\nContent-Length: ${echo.length}\r\n\r\n${echo}`);
        })
    );
    const http = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (incoming) => {
            const body = await incoming.text();
            const echo = `${incoming.url} ${Array.from(incoming.headers).join(";")} ${body}`;
            if (incoming.url.includes("/page")) {
                return new Response(body);
            }
            if (incoming.url.includes("/alarms")) {
                return Response.json({ reason: echo }, { status: 503 });
            }
            return Response.json({ error: "refused", error_description: echo }, { status: 401 });
        },
    });
    servers.push({ close: () => void http.stop(true) });
    ports.http = Number(http.port);
});

afterAll(() => {
    for (const server of servers) {
        server.close();
    }
});

interface Settings {
    timeout?: number;
    databaseConnectionString?: string;
    url?: string;
}

interface Checked {
    // oxlint-disable-next-line typescript/no-explicit-any -- The monitor types are not typed yet.
    check(monitor: any, heartbeat: any, server: any): Promise<void>;
}

/** What a heartbeat shows, and everything that was printed meanwhile. */
async function outcomeOf(run: () => Promise<void>, settings: Settings = {}) {
    const printed: Array<string> = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
        spyOn(console, level).mockImplementation((...items: Array<unknown>) => {
            printed.push(items.map((item) => Bun.inspect(item)).join(" "));
        })
    );
    const failure: unknown = await run().then(
        () => undefined,
        (error: unknown) => error
    );
    for (const spy of spies) {
        spy.mockRestore();
    }
    expect(failure).toBeDefined();
    const address = settings.databaseConnectionString ?? settings.url;
    return { failure, reason: describeConnectionError(failure, secretsOfMonitor(settings), hostOf(address)), printed };
}

const encoded = [0, 1, 2].map((shift) =>
    Buffer.from("x".repeat(shift) + SECRET)
        .toString("base64")
        .slice(4, 16)
);

function expectNoSecret(text: string) {
    for (const form of [SECRET, ...encoded]) {
        expect(text).not.toContain(form);
    }
}

const defaults = {
    timeout: 2,
    conditions: null,
    accepted_statuscodes_json: '["200-299"]',
    basic_auth_user: "me",
    basic_auth_pass: SECRET,
    isInvertKeyword: () => false,
};

const databases: Array<[Checked, string, () => number, string]> = [
    [asClass(redisCheck), "redis", () => ports.redis, "failed"],
    [asClass(postgresCheck), "postgres", () => ports.postgres, "28P01"],
    [asClass(mysqlCheck), "mysql", () => ports.mysql, "ER_ACCESS_DENIED_ERROR"],
    [asClass(mongodbCheck), "mongodb", () => 1, "ECONNREFUSED"],
    [asClass(mssqlCheck), "mssql", () => 1, "config.server"],
    [asClass(oracledbCheck), "oracle", () => 1, "NJS-"],
];

describe.each(databases)("connection string %#", (type, scheme, port, reason) => {
    const database = scheme === "redis" ? "0" : "x";
    test.each([
        ["no host", () => `${scheme}://me:${SECRET}`],
        ["a wrong port", () => `${scheme}://me:${SECRET}@h:abc/${database}`],
        ["a slash in the password", () => `${scheme}://me:a/${SECRET}@127.0.0.1:1/${database}`],
        ["no scheme", () => `me:${SECRET}@127.0.0.1:1/${database}`],
        ["a refused connection", () => `${scheme}://me:${SECRET}@127.0.0.1:1/${database}?password=${SECRET}`],
        ["a refused login", () => `${scheme}://me:${SECRET}@127.0.0.1:${port()}/${database}`],
        ["a pair without a name", () => `Server=127.0.0.1,1;Password=a;${SECRET};User Id=me`],
        ["only spaces", () => "  "],
    ])("%s", async (_name, connection) => {
        const settings = { ...defaults, databaseConnectionString: connection() };
        const outcome = await outcomeOf(() => type.check(settings, {}, {}), settings);

        expectNoSecret(outcome.reason);
        expectNoSecret(outcome.printed.join("\n"));
        expect(outcome.reason).not.toBe("");
    });

    test("a refused login keeps its code", async () => {
        const settings = {
            ...defaults,
            databaseConnectionString: `${scheme}://me:${SECRET}@127.0.0.1:${port()}/${database}`,
        };
        const outcome = await outcomeOf(() => type.check(settings, {}, {}), settings);

        expect(outcome.reason).toContain(reason);
    });
});

/** Addresses that a driver reads in another way than their author meant. */
const misread = ["?", "#", ":", "%", "=", "&", "/"].flatMap((sign) => {
    const password = `ti${sign}ger88`;
    return [
        () => `localhost/${password}@127.0.0.1:1/0`,
        (scheme: string) => `${scheme}://localhost:${password}@127.0.0.1:1/0`,
        (scheme: string) => `${scheme}://localhost/${password}@127.0.0.1:1/0`,
        (scheme: string) => `${scheme}://localhost:1?${password}@127.0.0.1:1/0`,
    ];
});

test.each(databases)("an address that the driver misreads is not repeated %#", async (type, scheme) => {
    for (const address of misread) {
        const settings = { ...defaults, databaseConnectionString: address(scheme) };
        const { reason, printed } = await outcomeOf(() => type.check(settings, {}, {}), settings);
        expect(reason + printed.join("")).not.toContain("ger88");
    }
});

test.each([
    [asClass(mysqlCheck), "mysql://localhost:1?a@127.0.0.1:1/x", 'has an "@" after a "?"'],
    [asClass(mongodbCheck), "mongodb://localhost:x=y", "mongodb://host:port/database, with user:password@"],
    [asClass(oracledbCheck), "localhost/x#y", "host:port/service, without a user name and password (NJS-515)"],
])("an address that cannot be read is explained %#", async (type, databaseConnectionString, text) => {
    const settings = { ...defaults, databaseConnectionString };
    const { reason } = await outcomeOf(() => type.check(settings, {}, {}), settings);
    expect(reason).toContain(text);
});

test.each([
    ["mysql://127.0.0.1:1/x?note=a@b", "percent-encoded"],
    ["mysql://127.0.0.1:1/x?note=a%40b", "ECONNREFUSED"],
    ["mysql://me@127.0.0.1:1/x?note=a@b", "ECONNREFUSED"],
    ["mariadb://me:p%3Fw@127.0.0.1:1/x", "ECONNREFUSED"],
    ['mysql://me@127.0.0.1:1/x?ssl={"minVersion":"TLSv1.2"}', "ECONNREFUSED"],
])("the MySQL address %s ends with an error about: %s", async (databaseConnectionString, text) => {
    const settings = { ...defaults, databaseConnectionString };
    const { reason } = await outcomeOf(() => asClass(mysqlCheck).check(settings, {}, {}), settings);
    expect(reason).toContain(text);
});

test.each(["&", "#", "&a=", "%"])("TLS settings with an unencoded %s are explained and not repeated", async (sign) => {
    const databaseConnectionString = `mysql://me@127.0.0.1:1/x?ssl={"passphrase":"Walrus${sign}Quokka99"`;
    const settings = { ...defaults, databaseConnectionString };
    const { reason, printed } = await outcomeOf(() => asClass(mysqlCheck).check(settings, {}, {}), settings);
    expect(reason).toContain('The "ssl" option of the connection string is not valid JSON');
    expect(reason + printed.join("")).not.toMatch(/Walrus|Quokka/);
});

test.each([
    ["ssl={'passphrase':'Walrus'}", "needs double quotes"],
    [`ssl='{"passphrase":"Walrus"}'`, "names an unknown profile"],
    ["ssl=Walrus", "names an unknown profile"],
    ["ssl=-----BEGIN PRIVATE KEY----- Walrus", "names an unknown profile"],
    ["charset=Walrus", "names an unknown character set"],
    ['ssl={"passphrase":"Walrus&ssl={}', "is not valid JSON"],
    ['ssl={}&ssl={"passphrase":"Walrus', "ECONNREFUSED"],
])("an option that cannot be used is not repeated: %s", async (option, text) => {
    const settings = { ...defaults, databaseConnectionString: `mysql://me@127.0.0.1:1/x?${option}` };
    const { reason, printed } = await outcomeOf(() => asClass(mysqlCheck).check(settings, {}, {}), settings);
    expect(reason).toContain(text);
    expect(reason + printed.join("")).not.toContain("Walrus");
});

const split = ["#", "/", "?"].flatMap((sign) => [
    `://shop:Walrus@Quokka99.invalid${sign}x4@127.0.0.1:1/0`,
    `://shop:Walrus@Quokka99.invalid:7${sign}x4@127.0.0.1:1/0`,
]);

test.each([
    [asClass(redisCheck), "redis"],
    [asClass(postgresCheck), "postgres"],
    [asClass(mysqlCheck), "mysql"],
    [asClass(mongodbCheck), "mongodb"],
    [asClass(mongodbCheck), "mongodb+srv"],
])("a part of the password that the driver takes for the host is not shown %#", async (type, scheme) => {
    const outcomes = split.map(async (address) => {
        const settings = { ...defaults, timeout: 1, databaseConnectionString: scheme + address };
        const failure: unknown = await type.check(settings, {}, {}).catch((error_: unknown) => error_);
        const host = hostOf(settings.databaseConnectionString);
        return [host, describeConnectionError(failure, secretsOfMonitor(settings), host)];
    });
    for (const [host, reason] of await Promise.all(outcomes)) {
        expect(host).toBeUndefined();
        expect(reason).not.toMatch(/Walrus|Quokka|x4/i);
        expect(reason).not.toBe("");
    }
});

test.each<[Checked, () => string, string]>([
    [asClass(postgresCheck), () => `postgres://me:p@127.0.0.1:${ports.postgres}/a@b`, "28P01"],
    [asClass(postgresCheck), () => `postgres://127.0.0.1:${ports.postgres}/x?user=me@b&password=p`, "28P01"],
    [asClass(postgresCheck), () => `postgres://me:p@127.0.0.1:${ports.postgres}/x?note=a@b`, "28P01"],
    [asClass(postgresCheck), () => `postgres://me:p@/x?host=/nonexistent/a@b`, "ENOENT"],
    [asClass(redisCheck), () => `redis://me:p@127.0.0.1:${ports.redis}?note=a@b`, "WRONGPASS"],
    [asClass(redisCheck), () => `redis://me:p@127.0.0.1:${ports.redis}/0#a@b`, "WRONGPASS"],
    [asClass(mysqlCheck), () => `mysql://me:p@127.0.0.1:${ports.mysql}/a@b`, "ER_ACCESS_DENIED_ERROR"],
    [asClass(mongodbCheck), () => "mongodb://me:p@127.0.0.1:1,127.0.0.1:2/a@b", "ECONNREFUSED"],
])("an address with an @ that the driver can read is still used %#", async (type, address, answer) => {
    const settings = { ...defaults, databaseConnectionString: address() };
    const { failure, reason } = await outcomeOf(() => type.check(settings, {}, {}), settings);
    expect(Bun.inspect(failure) + reason).toContain(answer);
});

test.each([
    ["https://pages.test:8443/@me", "pages.test:8443"],
    ["https://me:p@pages.test/x?mail=a@b", "pages.test"],
    ["postgres://me:p%40w@db.test:5432/x", "db.test:5432"],
    ["https://me:Walrus@Quokka99/x4@pages.test/", undefined],
    ["wss://me:Walrus@Quokka99?x4@pages.test/", undefined],
    ["https://me:Walrus@Quokka99/x?y4@pages.test/", undefined],
    ["https://me:Walrus@Quokka99/x?y=4@pages.test/", undefined],
    [String.raw`https://me:Walrus@Quokka99\x4@pages.test/`, undefined],
    ["https://me:p@localhost:8443/x?mail=a@b&c=d", "localhost:8443"],
])("the host of %s is %s", (address, host) => {
    expect(hostOf(address)).toBe(host);
});

const proto = 'syntax="proto3"; service S { rpc A (Q) returns (Q); } message Q { string a = 1; }';
const grpc = { grpcProtobuf: proto, grpcServiceName: "S", grpcMethod: "a" };
/** Fails with what was thrown. */
const unwrap = async (check: Effect.Effect<unknown, { readonly cause: unknown }>) => {
    await Effect.runPromise(Effect.mapError(check, ({ cause }) => cause));
};
const globalping = {
    check: (monitor: GlobalpingValues) => unwrap(globalpingCheck()(globalpingMonitor(monitor))),
};
const addresses: Array<[Checked, () => Settings & Record<string, string | number>, string]> = [
    [asClass(mqttCheck), () => ({ hostname: `mqtt://me:${SECRET}@h h`, port: 1, mqttPassword: SECRET }), ""],
    [asClass(mqttCheck), () => ({ hostname: "127.0.0.1", port: 1, mqttPassword: SECRET }), "ECONNREFUSED"],
    [webSocketType(), () => ({ url: `ws://me:${SECRET}@:x/` }), "Invalid WebSocket URL"],
    [webSocketType(), () => ({ url: `h/${SECRET}` }), "Invalid WebSocket URL"],
    [webSocketType(), () => ({ url: `ws://127.0.0.1:1/?token=${SECRET}` }), "ECONNREFUSED"],
    [webSocketType(), () => ({ url: `ws://127.0.0.1:${ports.http}/?token=${SECRET}` }), "401"],
    [asClass(rabbitMqCheck), () => ({ rabbitmqNodes: `["me:${SECRET}@h h"]`, rabbitmqPassword: SECRET }), "Node 1"],
    [
        asClass(rabbitMqCheck),
        () => ({ rabbitmqNodes: `["http://me:${SECRET}@127.0.0.1:1"]`, rabbitmqPassword: SECRET }),
        "ECONNREFUSED",
    ],
    [
        asClass(rabbitMqCheck),
        () => ({ rabbitmqNodes: `["http://127.0.0.1:${ports.http}"]`, rabbitmqPassword: SECRET }),
        "HTTP 503",
    ],
    [asClass(grpcKeywordCheck), () => ({ ...grpc, grpcUrl: `me:${SECRET}@h h`, grpcBody: "{}" }), "failed (14)"],
    [asClass(grpcKeywordCheck), () => ({ ...grpc, grpcUrl: "127.0.0.1:1", grpcBody: `{${SECRET}` }), "JSON"],
    [globalping, () => ({ subtype: "http", url: `me:${SECRET}@h h`, location: "x" }), ""],
    [globalping, () => ({ subtype: "http", url: "http://x.test", headers: `{${SECRET}`, location: "x" }), "JSON"],
    [snmpType(), () => ({ hostname: "h h", radiusPassword: SECRET, snmpVersion: "2c", snmpOid: "1.3.6" }), "ENOTFOUND"],
];

test.each(addresses)("address %#", async (type, configure, reason) => {
    const settings = { ...defaults, ...configure() };
    const outcome = await outcomeOf(() => type.check(settings, {}, {}), settings);

    expectNoSecret(outcome.reason);
    expectNoSecret(outcome.printed.join("\n"));
    expect(outcome.reason).toContain(reason);
});

const browser = new RealBrowserMonitorType(
    {},
    {},
    { allowAnyExecutable: false, installChromium: false, searchPath: "", screenshotDir: unusedDataPaths.screenshotDir }
);
const testBrowser = async (address: string) => {
    await browser.testRemoteBrowser(address);
};
const testDocker = async (dockerDaemon: string) => {
    await DockerHost.testDockerHost({ dockerType: "tcp", dockerDaemon }, unusedDataPaths.dockerTlsDir);
};
const testKafka = async (broker: string) => {
    const login = { mechanism: "plain", username: "me", password: SECRET };
    await asClass(kafkaProducerCheck).check({
        kafkaProducerBrokers: JSON.stringify([broker]),
        kafkaProducerTopic: "t",
        kafkaProducerMessage: SECRET,
        kafkaProducerSaslOptions: JSON.stringify(login),
        timeout: 2,
    });
};
const testOAuth = async (address: string, method: string) => {
    await unwrap(getOAuthClientCredentialsToken(address, "id", SECRET, "s", "a", method, 2000));
};
const testHeader = async (name: string, value: string) => {
    await request({ url: "http://127.0.0.1:1", headers: { [name]: value } });
};
const direct: Array<[() => Promise<void>, string]> = [
    [() => testBrowser(`ws://me:${SECRET}@127.0.0.1:1/${SECRET}?token=${SECRET}`), "ECONNREFUSED"],
    [() => testBrowser(`ws://me:${SECRET}@h h/`), "failed"],
    [() => testBrowser(`ws://127.0.0.1:${ports.http}/${SECRET}`), "failed"],
    [() => testDocker(`tcp://me:${SECRET}@h h`), "not valid"],
    [() => testDocker(`me:${SECRET}@h h`), ""],
    [() => testDocker(`tcp://me:${SECRET}@127.0.0.1:1`), "ECONNREFUSED"],
    [() => testKafka(`me:${SECRET}@h:x`), "Port should be"],
    [() => testKafka("127.0.0.1:1"), "ECONNREFUSED"],
    [() => testOAuth(`http://127.0.0.1:${ports.http}/token`, "client_secret_post"), "HTTP 401"],
    [() => testOAuth(`http://127.0.0.1:${ports.http}/token`, "client_secret_basic"), "HTTP 401"],
    [() => testOAuth(`http://me:${SECRET}@127.0.0.1:1/?key=${SECRET}`, "client_secret_post"), "ECONNREFUSED"],
    [() => testHeader(`X ${SECRET}`, "a"), "Invalid header name"],
    [() => testHeader("X", `${SECRET}\nb`), "invalid value"],
];

test.each(direct)("other connection %#", async (run, reason) => {
    const { failure } = await outcomeOf(run);

    // The whole error, because the callers print it.
    expectNoSecret(Bun.inspect(failure));
    expect(String(failure)).toContain(reason);
});

/** The processor time to read an address a number of times. */
const workOf = (address: string, times: number) => {
    const start = process.cpuUsage();
    for (let time = 0; time < times; time++) {
        hostOf(address);
        secretsOfMonitor({ databaseConnectionString: address });
    }
    const { user, system } = process.cpuUsage(start);
    return user + system;
};

describe("the reason", () => {
    const secrets = secretsOfMonitor({
        databaseConnectionString: "postgres://postgres:hunter22@db.test:5432/app",
        headers: '{"Accept":"application/json","X-Auth":"abcdefghijkl"}',
    });

    test.each([
        'password authentication failed for user "postgres"',
        "connect ECONNREFUSED db.test:5432",
        "expected application/json",
    ])("%s", (text) => {
        expect(describeConnectionError(new Error(text), secrets)).toBe(text);
    });

    test("only the host and the code are left of a text with a secret", () => {
        const error = Object.assign(new Error("login hunter22 refused"), { code: "28P01" });

        expect(describeConnectionError(error, secrets, "db.test:5432")).toBe(
            "Connection to db.test:5432 failed (28P01)"
        );
        expect(describeConnectionError(new Error("abcdefghijkl"), secrets)).toBe("Connection failed");
    });

    test("our own text is never changed", () => {
        expect(describeConnectionError(new CheckError("Set hunter22 elsewhere"), secrets)).toBe(
            "Set hunter22 elsewhere"
        );
    });

    test("a long text is cut, and a secret at the cut is found", () => {
        expect(describeConnectionError(new Error("a ".repeat(10_000)), secrets)).toHaveLength(10_001);
        expect(describeConnectionError(new Error(`${"- ".repeat(4998)}hunter22`), secrets)).toBe("Connection failed");
    });

    test("every part of an address but its host counts", () => {
        const address = secretsOfAddress("wss://host.test/abcdef123?key=short7");

        expect(address.isIn("host.test refused")).toBe(false);
        expect(address.isIn("no abcdef123")).toBe(true);
        expect(address.isIn("no short7")).toBe(true);
    });

    test.each([
        ["a short host", "postgres://shop:Walrus@Qk9#x4@127.0.0.1:1/0", "getaddrinfo ENOTFOUND qk9"],
        [
            "a number as the host",
            "postgres://shop:Walrus@4711#x4@127.0.0.1:1/0",
            "connect ECONNREFUSED 0.0.18.103:5432",
        ],
        ["a password after a backslash", String.raw`https://me:Walrus@Quokka99\Otter77@h.test/`, "no Otter77 here"],
        ["a short password", "postgres://shop:a7@db.test/0", "a7 is refused"],
        ["a password in an option of JSON", 'mysql://me@db.test/x?ssl={"passphrase":"tiger"}', "no tiger here"],
        ["an encoded option of JSON", "mysql://me@db.test/x?ssl=%7B%22key%22%3A%22tiger%22%7D", "no tiger here"],
        ["the rest of a password in an option", "postgres://db.test/x?password=wal&rus7a&a=b", "no rus7a here"],
        [
            "a password in an address in an option",
            "https://h.test/?next=https%3A%2F%2Fme%3Atiger%40b.test%2F",
            "no tiger here",
        ],
        ...["token", "auth", "code", "keyProfile", "sig"].map((name) => [
            `the rest of the option ${name}`,
            `https://h.test/?${name}=wal&rus=tiger7a9&a=b`,
            "no tiger7a9 here",
        ]),
        ["the rest of a later option", "https://h.test/?a=b&token=wal&rus=tiger7a9", "no wal&rus=tiger7a9 here"],
        ["an option after a question mark in the password", "mysql://me:p?w=1@db.test/x?token=tiger", "no tiger here"],
    ])("hides %s", (_name, databaseConnectionString, text) => {
        expect(secretsOfMonitor({ databaseConnectionString }).isIn(text)).toBe(true);
    });

    test.each([
        [
            "a switch before other options",
            "mysql://me:tiger@db.test/x?allowPublicKeyRetrieval=true&charset=utf8mb4_bin",
        ],
        ["an ordinary option", 'mysql://me:tiger@db.test/x?ssl={"minVersion":"TLSv1.2"}&charset=utf8mb4_bin'],
    ])("shows %s", (_name, databaseConnectionString) => {
        const shown = secretsOfMonitor({ databaseConnectionString });
        expect(shown.isIn("Unknown charset utf8mb4_bin, TLSv1.2 on db.test")).toBe(false);
        expect(shown.isIn("no tiger here")).toBe(true);
    });

    test.each([
        "authSource=admin",
        "authMechanism=PLAIN",
        "sslkey=/etc/client.pem",
        "tlsCertificateKeyFile=/etc/client.pem",
        "signal=9",
    ])("shows the name of an option after %s", (option) => {
        const shown = secretsOfMonitor({
            databaseConnectionString: `mongodb://me:tiger@db.test/x?${option}&readPreference=primary`,
        });
        expect(shown.isIn("Invalid readPreference primary")).toBe(false);
        expect(shown.isIn("no tiger here")).toBe(true);
    });

    test("a very short value counts only as a password", () => {
        const text = "Cannot GET /v1/items";
        expect(secretsOfMonitor({ headers: '{"X-Version":"v1"}' }).isIn(text)).toBe(false);
        expect(secretsOfMonitor({ bearer_token: "v1", mqttWebsocketPath: "v1" }).isIn(text)).toBe(false);
        expect(secretsOfMonitor({ basic_auth_pass: "v1" }).isIn(text)).toBe(true);
        expect(secretsOfMonitor({ body: "user=a&password=v1" }).isIn(text)).toBe(true);
        expect(secretsOfMonitor({ kafkaProducerSaslOptions: '{"password":"v1"}' }).isIn(text)).toBe(true);
    });

    // Work that grows with the square of the length takes 16 times as long for the long address.
    test.each<[string, (length: number) => string]>([
        ["dots as the host", (length) => `https://me:p@${".".repeat(length)}:x/?a=b@c`],
        ["addresses in options", (length) => `https://me:p@h.test/${"x://?a=".repeat(length / 7)}`],
        ["options", (length) => `mysql://me:p@h.test/x?${"password=a&".repeat(length / 11)}`],
        ["pairs", (length) => `Server=h;${"Password=a;".repeat(length / 11)}`],
        ["signs", (length) => `postgres://me:p@${"@:/?#&".repeat(length / 6)}`],
    ])("a long address of %s takes work in proportion to its length", (_name, make) => {
        const long = make(32_000);
        const short = make(2000);
        const rounds = Array.from({ length: 5 }, () => ({ long: workOf(long, 1), short: workOf(short, 16) }));
        const shortest = (side: "long" | "short") => Math.min(...rounds.map((round) => round[side]));
        expect(shortest("long") / shortest("short")).toBeLessThan(5);
    });

    test("anything can be thrown", () => {
        for (const thrown of [undefined, null, 5, {}, new Error("")]) {
            expect(typeof describeConnectionError(thrown, secrets)).toBe("string");
        }
    });
});

const httpMonitor = {
    ...defaults,
    id: 1,
    name: "m",
    type: "keyword",
    url: "http://x.test",
    maxredirects: 0,
    keyword: "absent",
    jsonPath: "$",
    jsonPathOperator: "==",
    expectedValue: "q",
    user_id: 1,
    oauth_token_url: "",
    oauth_client_id: "",
    oauth_client_secret: "",
    getAcceptedStatuscodes: () => ["200-499"],
    getIgnoreTls: () => false,
    isEnabledExpiryNotification: () => false,
    getSaveResponse: () => false,
    getSaveErrorResponse: () => false,
    saveResponseData: () => Promise.resolve(),
};
const proxyStore = {
    getRow: () =>
        Promise.resolve({
            protocol: "http",
            host: "127.0.0.1",
            port: ports.proxy,
            auth: 1,
            username: "proxyLogin5",
            password: SECRET,
            active: 1,
        }),
};
const checkHttp = async (
    settings: Partial<typeof httpMonitor> & { body?: string; method?: string; proxy_id?: number }
) => {
    const monitor = { ...httpMonitor, url: `http://127.0.0.1:${ports.http}/page`, method: "post", ...settings };
    return await outcomeOf(
        () =>
            checkHttpMonitor(monitor, {}, proxyStore, {
                certificates: noCertificates,
                config: defaultAppConfig,
            }),
        monitor
    );
};

describe("a proxy that repeats the request", () => {
    test("refuses the tunnel", async () => {
        const { failure, reason } = await checkHttp({ url: "https://x.test/", method: "get", proxy_id: 1 });

        expectNoSecret(Bun.inspect(failure));
        expect(reason).toBe("The proxy refused the connection (HTTP 407)");
    });

    test("answers the request itself", async () => {
        const { reason } = await checkHttp({ url: "http://x.test/", method: "get", proxy_id: 1 });

        expectNoSecret(reason);
        expect(reason).not.toContain("proxyLogin5");
        expect(reason).toBe("407 - [hidden], but keyword is not in [[hidden]]");
    });
});

describe("our own words stay, and what a server repeats does not", () => {
    const body = JSON.stringify({ password: SECRET });

    test("page content", async () => {
        const { reason } = await checkHttp({ body });

        expect(reason).toBe("200 - OK, but keyword is not in [[hidden]]");
    });

    test("a compared value", async () => {
        const { reason } = await checkHttp({ body, type: "json-query", jsonPath: "password" });

        expect(reason).toBe("JSON query does not pass (comparing [hidden] == q)");
    });

    test("a value that is not a single one", async () => {
        const { reason } = await checkHttp({ body, type: "json-query", jsonPath: "[password, password]" });

        expectNoSecret(reason);
        expect(reason).toStartWith("Error evaluating JSON query: JSON query returned the array [hidden], but a ");
    });

    test("ordinary text of a body", async () => {
        const { reason } = await checkHttp({ body: '{"a":"hello"}' });

        expect(reason).toBe('200 - OK, but keyword is not in [{"a":"hello"}]');
    });

    test.each([
        [
            "pass",
            { type: "json-query", body: '{"a":"x"}', jsonPath: "a" },
            "JSON query does not pass (comparing x == q)",
        ],
        ["keyword", { body: '{"a":"x"}' }, '200 - OK, but keyword is not in [{"a":"x"}]'],
        ["present", { body: '{"a":"x"}', keyword: "x", isInvertKeyword: () => true }, "but keyword is present in"],
    ])("the password %s", async (password, settings, text) => {
        const { reason } = await checkHttp({ ...settings, basic_auth_pass: password });

        expect(reason).toContain(text);
    });

    test("a gRPC answer and a gRPC error", async () => {
        using target = await grpcTarget("/S/A", (request, reply) => {
            if (request.includes("fail")) {
                reply({ code: 3, details: `invalid ${SECRET}` });
            } else {
                reply(null, request);
            }
        });
        const type = asClass(grpcKeywordCheck);
        const settings = { ...defaults, ...grpc, grpcUrl: `127.0.0.1:${target.port}`, keyword: "absent" };
        const send = (text: string) => {
            const asked = { ...settings, grpcBody: JSON.stringify({ a: text }) };
            return outcomeOf(() => type.check(asked, {}, {}), settings);
        };
        const answer = await send(SECRET);
        const error = await send("fail");

        expect(answer.reason).toBe("keyword [absent] is not in [[hidden]]");
        expect(error.reason).toBe("Connection failed (3)");
    });

    test("an MQTT timeout", async () => {
        const port = await listen(() => {});
        const settings = { ...defaults, timeout: 0.05, hostname: "127.0.0.1", port, mqttPassword: "message" };
        const type = asClass(mqttCheck);
        const { reason } = await outcomeOf(() => type.check(settings, {}, {}), settings);

        expect(reason).toBe("Timeout, Message not received");
    });
});

describe("a text with inserted parts", () => {
    const secrets = secretsOfMonitor({ basic_auth_pass: SECRET });

    test("the message has every part", () => {
        const inner = checkError`inner ${1}`;

        expect(checkError`a ${inner} b ${new Excerpt("cdef", 2)} ${undefined}`.message).toBe(
            "a inner 1 b cd... undefined"
        );
    });

    test("each part is checked on its own, also inside another error", () => {
        const driver = Object.assign(new Error(`refused ${SECRET}`), { code: "EACCES" });
        const error = checkError`outer: ${checkError`inner ${SECRET} ${"fine"}`}; ${driver}`;

        expect(describeConnectionError(error, secrets, "h")).toBe(
            "outer: inner [hidden] fine; Connection to h failed (EACCES)"
        );
    });

    test("a secret at the cut of an excerpt is found", () => {
        const text = `${"- ".repeat(20)}${SECRET}`;

        expect(describeConnectionError(checkError`${new Excerpt(text, 44)}`, secrets)).toBe("[hidden]");
    });
});

describe("the sensitive settings of a monitor", () => {
    const values = {
        secret: SECRET,
        password: SECRET,
        address: `x://me:${SECRET}@h`,
        named: `{"password":"${SECRET}"}`,
        headers: `{"X-Auth":"${SECRET}"}`,
        login: `{"mechanism":"plain","username":"me","password":"${SECRET}"}`,
        public: SECRET,
    };
    test.each(Object.entries(SENSITIVE_SETTINGS))("%s is read as %s", (name, reading) => {
        expect(secretsOfMonitor({ [name]: values[reading] }).isIn(`a ${SECRET} b`)).toBe(reading !== "public");
    });

    test("a setting is read by the name of its column too", () => {
        const columns = {
            radius_password: values.password,
            database_connection_string: values.address,
            grpc_body: values.named,
            grpc_url: values.address,
            rabbitmq_nodes: JSON.stringify([values.address]),
        };
        for (const [column, value] of Object.entries(columns)) {
            expect(secretsOfMonitor({ [column]: value }).isIn(`a ${SECRET} b`)).toBe(true);
        }
    });

    test("the token that a type keeps in its memory is hidden in an error", () => {
        const memory = { oauthAccessToken: { access_token: SECRET } };
        const error = new Error(`the server repeats ${SECRET}`);
        expect(describeConnectionError(error, secretsOfMonitor({}, memory))).not.toContain(SECRET);
    });

    test.each([
        ["XML with a prefix", `<ns:user>ordinary</ns:user><wsse:Password Type="t">${SECRET}</wsse:Password>`],
        ["XML with attributes", `<user>ordinary</user><password type="t">${SECRET}</password>`],
        ["CDATA", `<user>ordinary</user><password><![CDATA[${SECRET}]]></password>`],
        ["a nested form name", `user[name]=ordinary&user[password]=${SECRET}`],
        ["a header in a text", `ordinary\nAuthorization: Bearer ${SECRET}`],
        [
            "a pair with another name",
            JSON.stringify([
                { field: "password", value: SECRET },
                { field: "a", value: "ordinary" },
            ]),
        ],
        ["another format", `ordinary\n${SECRET}extended`],
        ["a form", `user=ordinary&password=${SECRET}`],
        ["XML", `<user>ordinary</user><Password>${SECRET}</Password>`],
        ["text inside JSON", JSON.stringify({ query: `login(user: "ordinary", password: "${SECRET}")` })],
        ["nested JSON", JSON.stringify({ a: [{ b: "ordinary" }, { auth: { x: SECRET } }] })],
        ["JSON inside a JSON string", JSON.stringify({ a: JSON.stringify({ user: "ordinary", password: SECRET }) })],
        ["a base64 text", `${SECRET}extended==`],
        ["a text with an equals sign at its end", `${SECRET}extended=`],
        ["a text that is not a form", `${SECRET}/extended=1`],
        [
            "a list of pairs",
            JSON.stringify([
                { name: "password", value: SECRET },
                { name: "a", value: "ordinary" },
            ]),
        ],
        ["a field called key", JSON.stringify({ key: SECRET, a: "ordinary" })],
        ["an address", JSON.stringify({ callback: `https://ordinary:${SECRET}@h/` })],
    ])("a body with %s is read by its names", (_name, body) => {
        const secrets = secretsOfMonitor({ body });

        expect(secrets.isIn(`no ${SECRET} here`)).toBe(true);
        expect(secrets.isIn("an ordinary answer")).toBe(false);
    });

    test("a name that only looks private", () => {
        const names = ["author", "design", "statusCode", "code", "keyword", "assignee"];
        const secrets = secretsOfMonitor({
            body: JSON.stringify(Object.fromEntries(names.map((name) => [name, SECRET]))),
        });

        expect(secrets.isIn(SECRET)).toBe(false);
        expect(secretsOfMonitor({ body: JSON.stringify({ authorization: SECRET }) }).isIn(SECRET)).toBe(true);
    });

    test("a successful check hides what is private as well", () => {
        expect(checkedText({ basic_auth_pass: SECRET })`Got ${SECRET} and ${"more"}`).toBe("Got [hidden] and more");
    });

    test("a long body does not take long", () => {
        const start = performance.now();
        for (const part of [
            "a",
            "a=",
            "a>",
            'a="',
            "a ",
            "<a",
            "<a>",
            "<a ",
            "<![CDATA[",
            "[",
            "a[",
            "password=x ",
            ";",
            ":",
            "?",
        ]) {
            const text = part.repeat(100_000 / part.length);
            secretsOfMonitor({ body: text, databaseConnectionString: text });
        }
        secretsOfMonitor({ url: ":".repeat(50_000) + "?".repeat(50_000) });

        expect(performance.now() - start).toBeLessThan(5000);
    });

    test.each([
        ["a short password after a slash", { databaseConnectionString: "me/tiger77@h:1/x" }, "tiger77"],
        ["a password with a question mark", { databaseConnectionString: "mysql://u:pa?ss=word@h/db" }, "pa?ss=word"],
        ["a fetched token", { oauthAccessToken: { access_token: SECRET } }, SECRET],
        ["the login of a proxy", { proxyInUse: { username: "me", password: SECRET } }, SECRET],
    ])("%s", (_name, settings, secret) => {
        expect(secretsOfMonitor(settings).isIn(`no ${secret} here`)).toBe(true);
    });

    describe.each(["Password", "Pwd", " PASSWORD "])("the SQL Server option %p", (name) => {
        test.each([
            ["tiger", "tiger"],
            ['"tig;er"', "tig;er"],
            ["'tig;er'", "tig;er"],
            ["{tiger}", "tiger"],
            ["{ti}}ger}", "ti}ger"],
            ['"ti""ger"', 'ti"ger'],
            ["'ti''ger'", "ti'ger"],
            [' "tig er" ', "tig er"],
            ['"ab;cd;ef;gh;ij"', "ab;cd;ef;gh;ij"],
        ])("%s", (written, secret) => {
            const databaseConnectionString = `Server=db.test,1433;Database=shop;User Id=me;${name}=${written};Encrypt=true`;
            const secrets = secretsOfMonitor({ databaseConnectionString });

            expect(parse(databaseConnectionString).get(name.trim().toLowerCase())).toBe(secret);
            expect(secrets.isIn(`no ${secret} here`)).toBe(true);
            expect(secrets.isIn("Login failed for user 'me' on db.test, database shop.")).toBe(false);
        });
    });

    test("an option after the host is not a part of the login", () => {
        const secrets = secretsOfMonitor({
            databaseConnectionString: "shop/tigerpw@db.example.test:1521/XE?wallet=a@b",
        });
        expect(secrets.isIn("no tigerpw here")).toBe(true);
        expect(secrets.isIn("getaddrinfo ENOTFOUND db.example.test")).toBe(false);
    });

    test.each(["yes!!", "no$#@!", "--false--"])("the password %s is private", (value) => {
        const secrets = secretsOfMonitor({ databaseConnectionString: `Server=h;Password=${value};Database=x` });
        expect(secrets.isIn(`refused ${value} here`)).toBe(true);
    });

    test.each(["true", "False"])("the option value %s is not private", (value) => {
        const databaseConnectionString = `Server=h;Password=tiger7;TrustServerCertificate=${value};Database=x`;
        const secrets = secretsOfMonitor({ databaseConnectionString });
        expect(secrets.isIn("It is not true, false or yes")).toBe(false);
        expect(secrets.isIn("no tiger7 here")).toBe(true);
    });

    test("a malformed SQL Server connection string still hides what follows the name", () => {
        const secrets = secretsOfMonitor({ databaseConnectionString: 'Server=h;Password=tiger;Database="x' });
        expect(secrets.isIn("no tiger here")).toBe(true);
    });
});
