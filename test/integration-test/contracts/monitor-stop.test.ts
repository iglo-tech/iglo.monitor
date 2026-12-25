import { expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import { stubCertificate } from "./outbound-stub";
import type { Client, Fields } from "./harness";
import { StandIn, within } from "./monitor-checks";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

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

// The library that asks a mail server cannot be told to stop.
const uncancellable = { type: "smtp", hostname: "127.0.0.1", smtpSecurity: "none" };

test.concurrent("a pause does not wait for a check that cannot be ended, and its late result is dropped", async () => {
    using target = new StandIn();
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        // The check gives up on the silent server after half of its timeout.
        const { id } = await add(client, { ...uncancellable, port: target.port, timeout: 6 });
        await until(() => target.accepted > 0, "the check");

        expect(record(await within(2, () => client.request("pauseMonitor", id))).ok).toBe(true);
        // Past the moment at which the check has failed.
        await Bun.sleep(4000);
        expect(await target.allClosed(5000)).toBe(true);
        expectNoResult(server);
    });
});

test.concurrent("a stop of the server does not wait for running checks", async () => {
    using target = new StandIn();
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        await add(client, { type: "http", url: `http://127.0.0.1:${target.port}/` });
        await add(client, { ...uncancellable, port: target.port });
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
