import { createECDH, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const STOPPED = "The server stopped before the service confirmed the message";
const countOf = (text: string, part: string) => text.split(part).length - 1;

interface Hanging {
    /** The notifications of the monitor. The first one hangs. */
    readonly notifications: Array<Fields>;
    /** Whether the first message has reached its service. */
    readonly isReached: () => boolean;
    readonly close?: () => void;
}

/** Stops the server while an alert of a check hangs, and checks how long that takes and what the log says. */
async function stopDuring(name: string, prepare: (server: ContractServer) => Hanging, programs = {}) {
    const { server, client } = await ContractServer.startWithAdmin({ programs });
    const { notifications, isReached, close } = prepare(server);
    await server.during(async () => {
        // Creates the keys of the server for Web push.
        await client.request("getWebpushVapidPublicKey");
        const ids: Array<number> = [];
        for (const [index, config] of notifications.entries()) {
            const reply = await client.request("addNotification", { name: `Contract ${index}`, ...config }, null);
            ids.push(number(record(reply).id));
        }
        server.outbound.respond = ({ url }) =>
            url === "http://web.test/" ? new Response("", { status: 503 }) : new Promise<Response>(() => {});
        if (notifications[0].type === "GoogleChat") {
            server.outbound.respond = ({ url }) => new Response("", { status: url === "http://web.test/" ? 503 : 429 });
        }
        const notificationIDList = Object.fromEntries(ids.map((id) => [id, true]));
        await client.request(
            "add",
            monitorPayload({ type: "http", url: "http://web.test/", interval: 3600, maxretries: 0, notificationIDList })
        );
        await until(isReached, "the message");

        const begin = performance.now();
        let output = "";
        let seconds = 0;
        let checks: Array<Fields> = [];
        let deliveries: Array<Fields> = [];
        await server.restart(() => {
            seconds = (performance.now() - begin) / 1000;
            output = server.output();
            // The restarted server checks the monitor again.
            checks = server.query("SELECT status FROM heartbeat");
            deliveries = server.query("SELECT last_notification_at AS time FROM monitor_notification");
        });
        console.log(`${name}: the server stopped after ${seconds.toFixed(1)} s`);
        close?.();
        expect(seconds).toBeWithin(10, 20);
        expect(countOf(output, "Gave up 1 message, because the server stops")).toBe(1);
        for (const index of notifications.keys()) {
            expect(countOf(output, `Cannot send notification to Contract ${index}`)).toBe(1);
        }
        // The log shows the source around an error as well.
        expect(countOf(output, `error: ${STOPPED}`)).toBe(notifications.length);
        expect(output).toContain("Graceful shutdown successful!");
        expect(checks).toEqual([{ status: 0 }]);
        expect(deliveries).toEqual(notifications.map(() => ({ time: null })));
    });
}

const requestsTo = (server: ContractServer, host: string) =>
    server.outbound.requests.filter(({ url }) => new URL(url).host === host).length;
const webhook = (host: string) => ({ type: "webhook", webhookURL: `http://${host}/`, webhookContentType: "json" });

test.concurrent("a stop ends a queue of alerts, and starts none of those that wait", async () => {
    let reached = 0;
    let waiting = 0;
    await stopDuring("Webhook and a queue", (server) => ({
        notifications: [webhook("first.test"), webhook("second.test"), webhook("third.test")],
        isReached: () => {
            reached = requestsTo(server, "first.test");
            return reached === 1;
        },
        close: () => {
            waiting = requestsTo(server, "second.test") + requestsTo(server, "third.test");
        },
    }));
    expect({ reached, waiting }).toEqual({ reached: 1, waiting: 0 });
});

test.concurrent("a stop ends a request of a provider that is not rewritten yet", () =>
    stopDuring("Pumble", (server) => ({
        notifications: [{ type: "pumble", webhookURL: "http://pumble.test/" }],
        isReached: () => requestsTo(server, "pumble.test") === 1,
    })));

test.concurrent("a stop ends the wait of Google Chat for its next try", () =>
    stopDuring("Google Chat", (server) => ({
        notifications: [{ type: "GoogleChat", googleChatWebhookURL: "http://chat.test/", googleChatMaxRetries: 10 }],
        isReached: () => requestsTo(server, "chat.test") === 1,
    })));

test.concurrent("a stop ends a mail to a server that does not answer", () => {
    let connections = 0;
    const mail = Bun.listen({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open: (socket) => void socket.write("220 contract ESMTP\r\n"),
            data: () => {
                connections++;
            },
        },
    });
    return stopDuring("SMTP", () => ({
        notifications: [
            {
                type: "smtp",
                smtpHost: "127.0.0.1",
                smtpPort: mail.port,
                smtpSecure: false,
                smtpIgnoreSTARTTLS: true,
                smtpFrom: "from@mail.test",
                smtpTo: "to@mail.test",
            },
        ],
        isReached: () => connections === 1,
        close: () => mail.stop(true),
    }));
});

test.concurrent("a stop does not wait longer for a push service that does not answer", () => {
    let requests = 0;
    const service = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        // Otherwise Bun closes the connection after 10 s, which is the limit that this checks.
        idleTimeout: 0,
        tls: stubCertificate,
        fetch: () => {
            requests++;
            return new Promise<Response>(() => {});
        },
    });
    const keys = {
        p256dh: createECDH("prime256v1").generateKeys("base64url"),
        auth: randomBytes(16).toString("base64url"),
    };
    return stopDuring("Web push", () => ({
        notifications: [{ type: "Webpush", subscription: { endpoint: `${service.url.href}device`, keys } }],
        isReached: () => requests === 1,
        close: () => void service.stop(true),
    }));
});

test.concurrent("a stop does not wait longer for Apprise", () =>
    stopDuring(
        "Apprise",
        (server) => ({
            notifications: [{ type: "apprise", appriseURL: "json://target.test" }],
            isReached: () => fs.existsSync(path.join(server.dataDir, "started")),
        }),
        { apprise: 'touch "$HOME/started"; exec sleep 60' }
    ));
