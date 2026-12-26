import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import { stubCertificate } from "./outbound-stub";
import type { Client, Fields } from "./harness";
import { StandIn, eventually, within } from "./monitor-checks";
import { monitorPayload } from "./payloads";
import { grpcServer, proto } from "./stand-ins/grpc";
import { kafkaStandIn } from "./stand-ins/kafka";
import { sockets, startServer as startMongo, stopStandIns as stopMongo } from "./stand-ins/mongodb";
import { mqttBroker } from "./stand-ins/mqtt";

setDefaultTimeout(60_000);
afterAll(stopMongo);

const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/hook", webhookContentType: "json" };

async function add(client: Client, values: Fields) {
    const notification = record(await client.request("addNotification", hook, null));
    const monitor = monitorPayload({
        interval: 3600,
        maxretries: 0,
        timeout: 60,
        notificationIDList: { [number(notification.id)]: true },
        ...values,
    });
    const added = record(await client.request("add", monitor));
    expect(added.ok).toBe(true);
    return { id: number(added.monitorID), monitor };
}

/** Nothing was stored or announced, and no promise of the check was left alone. */
function expectNoResult(server: ContractServer) {
    expect(server.query("SELECT status FROM heartbeat")).toEqual([]);
    expect(server.outbound.requests.filter(({ url }) => url === hook.webhookURL)).toEqual([]);
    expect(server.output()).not.toMatch(/unhandled|uncaught/i);
}

for (const [name, act] of [
    ["pause", (client: Client, { id }: { id: number }) => client.request("pauseMonitor", id)],
    ["delete", (client: Client, { id }: { id: number }) => client.request("deleteMonitor", id, false)],
    [
        "edit",
        (client: Client, { id, monitor }: { id: number; monitor: Fields }) =>
            client.request("editMonitor", { ...monitor, id, url: "http://127.0.0.1:1/" }),
    ],
] as const) {
    test.concurrent(`a ${name} ends a running HTTP check at once`, async () => {
        using target = new StandIn();
        const { server, client } = await ContractServer.startWithAdmin();
        await server.during(async () => {
            const added = await add(client, { type: "http", url: `http://127.0.0.1:${target.port}/` });
            await until(() => target.accepted > 0, "the check");

            const answer = await within(5, () => act(client, added));
            expect(record(answer).ok).toBe(true);
            expect(await target.allClosed(5000)).toBe(true);
            // The check of the edited monitor asks another address and may have its own result by now.
            if (name !== "edit") {
                expectNoResult(server);
            } else {
                const messages = server.query("SELECT msg FROM heartbeat").map((beat) => String(beat.msg));
                expect(messages.filter((msg) => /abort|timeout/i.test(msg))).toEqual([]);
            }
        });
    });
}

const databases: Array<[string, (port: number) => string]> = [
    ["postgres", (port) => `postgres://user:pass@127.0.0.1:${port}/shop`],
    ["redis", (port) => `redis://127.0.0.1:${port}`],
    ["redis", (port) => `rediss://127.0.0.1:${port}`],
    ["mysql", (port) => `mysql://user@127.0.0.1:${port}/shop`],
    ["sqlserver", (port) => `Server=127.0.0.1,${port};Database=shop;User Id=user;Password=pass;Encrypt=false`],
];

test.concurrent("a pause ends a running check of a database at once", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        for (const [type, address] of databases) {
            using target = new StandIn();
            const { id } = await add(client, { type, databaseConnectionString: address(target.port) });
            await until(() => target.accepted > 0, `the check of ${type}`);

            expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
            expect([type, await target.allClosed(2000)]).toEqual([type, true]);
        }
        expectNoResult(server);
    });
});

test.concurrent("a pause ends a running command of a MongoDB check at once", async () => {
    const { port, commands } = await startMongo({ freezes: true });
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const databaseConnectionString = `mongodb://127.0.0.1:${port}/shop`;
        const { id } = await add(client, { type: "mongodb", databaseConnectionString });
        await until(() => commands.length > 0, "the command");

        expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
        expect(await eventually(() => sockets.size === 0, 2000)).toBe(true);
        expectNoResult(server);
    });
});

// Their drivers cannot be reached before the server has greeted them.
test.concurrent.each([
    ["mongodb", (port: number) => ({ databaseConnectionString: `mongodb://127.0.0.1:${port}/shop` })],
    [
        "oracledb",
        (port: number) => ({
            databaseConnectionString: `127.0.0.1:${port}/shop`,
            basic_auth_user: "user",
            basic_auth_pass: "pass",
        }),
    ],
])("a pause does not wait for a %s server without a greeting, which is left at the timeout", async (type, address) => {
    using target = new StandIn();
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { id } = await add(client, { type, ...address(target.port), timeout: 4 });
        await until(() => target.accepted > 0, "the check");

        expect(record(await within(2, () => client.request("pauseMonitor", id))).ok).toBe(true);
        expect(await target.allClosed(6000)).toBe(true);
        expect(target.accepted).toBe(1);
        expectNoResult(server);
    });
});

// How many connections the check has made by the time it waits for the silent server.
for (const [name, values, connections] of [
    ["TCP with TLS", { type: "port", smtpSecurity: "secure", expiryNotification: true }, 2],
    ["TCP with STARTTLS", { type: "port", smtpSecurity: "starttls", expiryNotification: true }, 2],
    ["expected TLS alert", { type: "port", expectedTlsAlert: "certificate_required" }, 1],
    ["WebSocket", { type: "websocket-upgrade" }, 1],
] as const) {
    test.concurrent(`a pause ends a running ${name} check and its connection`, async () => {
        using target = new StandIn();
        const { server, client } = await ContractServer.startWithAdmin();
        await server.during(async () => {
            const { id } = await add(client, {
                ...values,
                hostname: "127.0.0.1",
                port: target.port,
                url: `ws://127.0.0.1:${target.port}/`,
            });
            await until(() => target.accepted >= connections, "the check");

            expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
            expect(await target.allClosed(5000)).toBe(true);
            expectNoResult(server);
        });
    });
}

// This type cannot be told to stop yet.
const uncancellable = (port: number) => ({
    type: "gamedig",
    game: "minecraft",
    hostname: "127.0.0.1",
    port,
    gamedigGivenPortOnly: true,
});

test.concurrent("a pause does not wait for a check that cannot be ended, and its late result is dropped", async () => {
    using target = new StandIn();
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const { id } = await add(client, { ...uncancellable(target.port), timeout: 3 });
        await until(() => target.accepted > 0, "the check");

        expect(record(await within(2, () => client.request("pauseMonitor", id))).ok).toBe(true);
        // Past the moment at which the check has failed.
        await Bun.sleep(4000);
        expect(await target.allClosed(5000)).toBe(true);
        expectNoResult(server);
    });
});

const local = { hostname: "127.0.0.1" };
const messaging: Array<[string, (port: number) => Fields]> = [
    ["smtp", (port) => ({ ...local, port, smtpSecurity: "nostarttls" })],
    ["rabbitmq", (port) => ({ rabbitmqNodes: [`http://127.0.0.1:${port}`] })],
    [
        "grpc-keyword",
        (port) => ({
            grpcUrl: `127.0.0.1:${port}`,
            grpcProtobuf: proto,
            grpcServiceName: "test.Shop",
            grpcMethod: "echo",
            grpcBody: '{"message":"mute"}',
            keyword: "open",
        }),
    ],
    ["mqtt", (port) => ({ ...local, port, mqttTopic: "silent", mqttSuccessMessage: "open" })],
    [
        "kafka-producer",
        (port) => ({
            kafkaProducerBrokers: [`127.0.0.1:${port}`],
            kafkaProducerTopic: "shop",
            kafkaProducerMessage: "hello",
        }),
    ],
];

/** Pauses the monitor of a check that has begun to wait. Its connections end long before its timeout. */
async function pauseWaiting(client: Client, values: Fields, waits: () => boolean, allClosed: () => Promise<boolean>) {
    const { id } = await add(client, { ...values, timeout: 30 });
    await until(waits, `the check of ${String(values.type)}`);
    expect(record(await within(2, () => client.request("pauseMonitor", id))).ok).toBe(true);
    expect([values.type, await allClosed()]).toEqual([values.type, true]);
}

test.concurrent("a pause does not wait for a messaging server that says nothing", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        await Promise.all(
            messaging.map(async ([type, settings]) => {
                using target = new StandIn();
                const isAsked = () => target.accepted > 0;
                await pauseWaiting(client, { type, ...settings(target.port) }, isAsked, () => target.allClosed(2000));
                expect([type, target.accepted]).toEqual([type, 1]);
            })
        );
        expectNoResult(server);
    });
});

test.concurrent("a pause does not wait for a messaging server that stops answering", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        let greeted = 0;
        let begun = 0;
        using mail = new StandIn({
            open: (socket) => void socket.write("220 mail.test ESMTP\r\n"),
            data: () => void greeted++,
        });
        // The head of an answer, without the rest.
        using rabbit = new StandIn({
            data: (socket) => {
                socket.write("HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{");
                begun++;
            },
        });
        const grpc = await grpcServer();
        let isMuted = false;
        void grpc.muted.then(() => (isMuted = true));
        using mqtt = await mqttBroker({});
        using kafka = kafkaStandIn({ mutedAt: "produce" });
        const waiting = new Map<string, [number, () => boolean, () => Promise<boolean>]>([
            ["smtp", [mail.port, () => greeted > 0, () => mail.allClosed(2000)]],
            ["rabbitmq", [rabbit.port, () => begun > 0, () => rabbit.allClosed(2000)]],
            ["grpc-keyword", [grpc.port, () => isMuted, () => grpc.allClosed(2000)]],
            ["mqtt", [mqtt.port, () => mqtt.subscribed.length > 0, () => mqtt.allClosed(2000)]],
            ["kafka-producer", [kafka.port, () => kafka.requests.includes("produce"), () => kafka.allClosed(2000)]],
        ]);
        try {
            await Promise.all(
                messaging.map(async ([type, settings]) => {
                    const [port, waits, allClosed] = waiting.get(type) ?? [];
                    if (port === undefined || waits === undefined || allClosed === undefined) {
                        throw new Error(`There is no server for ${type}`);
                    }
                    await pauseWaiting(client, { type, ...settings(port) }, waits, allClosed);
                })
            );
            expectNoResult(server);
        } finally {
            grpc.stop();
        }
    });
});

test.concurrent("a stop of the server does not wait for running checks", async () => {
    using target = new StandIn();
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        await add(client, { type: "http", url: `http://127.0.0.1:${target.port}/` });
        await add(client, uncancellable(target.port));
        await until(() => target.accepted > 1, "the checks");

        // The stop itself takes a few seconds, and the checks have 30 and more.
        await within(20, () => server.restart());
        expect(server.output()).toContain("Graceful shutdown successful!");
        expectNoResult(server);
    });
});

test.concurrent("a pause does not wait for the second connection of a certificate check", async () => {
    using target = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response("ok") });
    // Passes the first connection on to the site, and says nothing on every later one.
    let connections = 0;
    let closed = 0;
    using gate = Bun.listen<{ site?: Bun.Socket; waiting: Array<Uint8Array> }>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            async open(socket) {
                socket.data = { waiting: [] };
                if (++connections > 1) {
                    return;
                }
                socket.data.site = await Bun.connect({
                    hostname: "127.0.0.1",
                    port: target.port ?? 0,
                    socket: { data: (_site, chunk) => void socket.write(chunk) },
                });
                for (const chunk of socket.data.waiting) {
                    socket.data.site.write(chunk);
                }
            },
            data(socket, chunk) {
                if (socket.data.site) {
                    socket.data.site.write(chunk);
                } else {
                    socket.data.waiting.push(Uint8Array.from(chunk));
                }
            },
            close: () => void closed++,
        },
    });
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const url = `https://127.0.0.1:${gate.port}/`;
        const { id } = await add(client, { type: "http", url, ignoreTls: true, expiryNotification: true });
        await until(() => connections > 1, "the certificate check");

        expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
        await until(() => closed > 1, "the end of the certificate check");
        expectNoResult(server);
    });
});

test.concurrent("a pause does not wait for a certificate notice that gets no answer", async () => {
    using target = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response("ok") });
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const limits = { tlsExpiryNotifyDays: [1_000_000] };
        expect(await client.request("setSettings", limits, "")).toMatchObject({ ok: true });
        let notices = 0;
        server.outbound.respond = () => {
            notices++;
            return new Promise<Response>(() => {});
        };
        const url = `https://127.0.0.1:${target.port}/`;
        const { id } = await add(client, { type: "http", url, ignoreTls: false, expiryNotification: true });
        await until(() => notices > 0, "the certificate notice");

        expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
    });
});

test.concurrent("a pause ends a token request that gets no answer", async () => {
    using tokens = new StandIn();
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const oauth = {
            authMethod: "oauth2-cc",
            oauth_auth_method: "client_secret_basic",
            oauth_token_url: `http://127.0.0.1:${tokens.port}/token`,
            oauth_client_id: "a",
            oauth_client_secret: "b",
        };
        const { id } = await add(client, { type: "http", url: "http://127.0.0.1:1/", ...oauth });
        await until(() => tokens.accepted > 0, "the token request");

        expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
        expect(await tokens.allClosed(5000)).toBe(true);
        expectNoResult(server);
    });
});

// Nobody trusts the certificate. The HTTP monitor of these tests accepts it, and the port monitor is down for it.
test.concurrent.each([
    ["http", (port: number) => ({ type: "http", url: `https://127.0.0.1:${port}/` }), 1, "200 - OK"],
    [
        "port",
        (port: number) => ({ type: "port", hostname: "127.0.0.1", port, smtpSecurity: "secure" }),
        0,
        "TLS Connection failed: Certificate is invalid",
    ],
])(
    "a resumed %s monitor does not send the certificate notice that is under way",
    async (_type, settings, status, msg) => {
        using target = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            tls: stubCertificate,
            fetch: () => new Response("ok"),
        });
        const { server, client } = await ContractServer.startWithAdmin();
        await server.during(async () => {
            const limits = { tlsExpiryNotifyDays: [1_000_000] };
            expect(await client.request("setSettings", limits, "")).toMatchObject({ ok: true });
            const answer = Promise.withResolvers<Response>();
            let notices = 0;
            server.outbound.respond = ({ body }) => {
                // A monitor that is down also sends its alert here.
                if (!body.includes("will expire in ")) {
                    return new Response("ok");
                }
                notices++;
                return answer.promise;
            };
            const values = { ...settings(target.port ?? 0), ignoreTls: false, expiryNotification: true };
            const { id } = await add(client, values);
            await until(() => notices > 0, "the certificate notice");

            expect(record(await client.request("pauseMonitor", id)).ok).toBe(true);
            expect(record(await client.request("resumeMonitor", id)).ok).toBe(true);
            const beats = () => server.query("SELECT status, msg FROM heartbeat");
            await until(() => beats().length > 0, "the check after the resume");
            answer.resolve(new Response("ok"));
            const records = () => server.query("SELECT type FROM notification_sent_history");
            await until(() => records().length > 0, "the record of the notice");

            // An error from the notice would put another text here.
            expect(beats()).toEqual([{ status, msg }]);
            expect(records()).toHaveLength(1);
            expect(notices).toBe(1);
        });
    }
);

test.concurrent("a port check that was given up does not store the certificate that it still reads", async () => {
    using target = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response() });
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        // Holds what a client sends until the test lets the TLS handshake go on.
        const held = Promise.withResolvers<void>();
        let handshakes = 0;
        let closed = 0;
        using gate = Bun.listen<{ site?: Promise<Bun.Socket> }>({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                open: (socket) => void (socket.data = {}),
                data(socket, chunk) {
                    const sent = Uint8Array.from(chunk);
                    if (socket.data.site === undefined) {
                        handshakes++;
                        socket.data.site = held.promise.then(() =>
                            Bun.connect({
                                hostname: "127.0.0.1",
                                port: target.port ?? 0,
                                socket: { data: (_site, answer) => void socket.write(answer) },
                            })
                        );
                    }
                    void socket.data.site.then((site) => site.write(sent));
                },
                close: () => void closed++,
            },
        });
        const values = { type: "port", hostname: "127.0.0.1", port: gate.port, smtpSecurity: "secure" };
        const { id } = await add(client, { ...values, expiryNotification: true, ignoreTls: true });
        await until(() => handshakes > 0, "the TLS handshake");

        expect(record(await client.request("pauseMonitor", id)).ok).toBe(true);
        held.resolve();
        // The one that only asked whether the port is open, and the one with the handshake.
        await until(() => closed > 1, "the end of the check");
        await Bun.sleep(500);
        expect(server.query("SELECT monitor_id FROM monitor_tls_info")).toEqual([]);
        expectNoResult(server);
    });
});
