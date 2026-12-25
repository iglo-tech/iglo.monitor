import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import * as Effect from "effect/Effect";
import webpush from "web-push";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";
import { testRegistry } from "@/../test/notification-registry";
import { setDefaults } from "@/server/http-client";
import { sendNotification } from "@/server/notification-provider-registry";
import { sendWebPush } from "@/server/web-push-delivery";

/** The part of the endpoint that lets anyone send to this subscription. */
const TOKEN = "secret-subscription-token";
const ENVIRONMENT = ["notification_proxy", "NO_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED"] as const;
const original = ENVIRONMENT.map((name) => [name, process.env[name]] as const);

/** What the push service does with a request. */
let answer: "accept" | "trickle" | "silence" | "refuse" | "redirect" = "accept";
let requests = 0;
let requestLine = "";
let openAtService = 0;
let openAtMute = 0;
/** What the proxy does with a tunnel. */
let proxyMode: "connect" | "mute" | "silence" | "slow" | "late" | "refuse" = "connect";
let tunnels: Array<{ target: string; authorization: string }> = [];
const openAtProxy = new Set<net.Socket>();
const timers = new Set<Timer>();

const service = Bun.listen<{ timer?: Timer }>({
    hostname: "127.0.0.1",
    port: 0,
    tls: stubCertificate,
    socket: {
        open: (socket) => {
            openAtService++;
            socket.data = {};
        },
        close: (socket) => {
            openAtService--;
            clearInterval(socket.data.timer);
        },
        data(socket, data) {
            requests++;
            requestLine = data.toString().split("\r\n")[0] ?? "";
            const end = (status: string, body = "") =>
                socket.end(`HTTP/1.1 ${status}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
            if (answer === "accept") {
                end("201 Created");
            } else if (answer === "redirect") {
                end("301 Moved Permanently");
            } else if (answer === "refuse") {
                end("410 Gone", `No subscription ${TOKEN}`);
            } else if (answer === "trickle") {
                socket.write("HTTP/1.1 201 Created\r\nContent-Length: 1000\r\n\r\n");
                socket.data.timer = setInterval(() => socket.write("x"), 100);
            }
        },
    },
});

/** Accepts a connection and never says anything, also not for TLS. */
const mute = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
        open: () => void openAtMute++,
        close: () => void openAtMute--,
        data() {},
    },
});

const proxy = http.createServer();
proxy.on("connect", (request, socket: net.Socket) => {
    tunnels.push({ target: request.url ?? "", authorization: request.headers["proxy-authorization"] ?? "" });
    openAtProxy.add(socket);
    socket.on("error", () => socket.destroy());
    // A server socket stays half open after the other side has closed.
    socket.on("end", () => socket.destroy());
    socket.on("close", () => openAtProxy.delete(socket));
    socket.resume();
    const connect = () => {
        const upstream = net.connect(proxyMode === "mute" ? mute.port : service.port, "127.0.0.1", () => {
            socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
            upstream.pipe(socket);
            socket.pipe(upstream);
        });
        upstream.on("error", () => socket.destroy());
        socket.on("close", () => upstream.destroy());
    };
    if (proxyMode === "connect" || proxyMode === "mute") {
        connect();
    } else if (proxyMode === "slow") {
        timers.add(setTimeout(connect, 2000));
    } else if (proxyMode === "late") {
        timers.add(setTimeout(connect, 1000));
    } else if (proxyMode === "refuse") {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\nUnknown login hunter2secret");
    }
});

let proxyAddress = "";

beforeAll(async () => {
    await new Promise<void>((resolve) => {
        proxy.listen(0, "127.0.0.1", resolve);
    });
    const address = proxy.address();
    proxyAddress = `http://owner:hunter2%40secret@127.0.0.1:${typeof address === "object" && address?.port}`;
});

beforeEach(() => {
    answer = "accept";
    proxyMode = "connect";
    requests = 0;
    tunnels = [];
    delete process.env.notification_proxy;
    delete process.env.NO_PROXY;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    setDefaults({ timeout: 1000 });
});

afterAll(() => {
    for (const [name, value] of original) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
    setDefaults({ timeout: 300_000 });
    timers.forEach(clearTimeout);
    openAtProxy.forEach((socket) => socket.destroy());
    proxy.close();
    service.stop(true);
    mute.stop(true);
});

const certificateFile = path.join(import.meta.dirname, "../../integration-test/contracts/fixtures/stub.crt");
const keys = webpush.generateVAPIDKeys();
const settings = new Map([
    ["webpushPublicVapidKey", keys.publicKey],
    ["webpushPrivateVapidKey", keys.privateKey],
]);

function subscriptionTo(host: string, port = service.port) {
    const browser = crypto.createECDH("prime256v1");
    return {
        endpoint: `https://${host}:${port}/push/${TOKEN}`,
        keys: { p256dh: browser.generateKeys("base64url"), auth: crypto.randomBytes(16).toString("base64url") },
    };
}

/** The result of a delivery as the owner sees it. */
function deliver(host = "127.0.0.1", stored = settings, endpoint = subscriptionTo(host).endpoint) {
    const subscription = { ...subscriptionTo(host), endpoint };
    return sendNotification(
        testRegistry(null, process.env.notification_proxy, { get: async (name: string) => stored.get(name) ?? null }),
        { type: "Webpush", subscription },
        "Contract Testing"
    ).then(String, String);
}

/** A closed connection is noticed by the other side a moment later. */
async function expectClosed() {
    const deadline = Date.now() + 5000;
    while ((openAtService > 0 || openAtMute > 0 || openAtProxy.size > 0) && Date.now() < deadline) {
        await Bun.sleep(20);
    }
    const open = { service: openAtService, mute: openAtMute, proxy: openAtProxy.size };
    expect(open).toEqual({ service: 0, mute: 0, proxy: 0 });
}

describe("without a proxy", () => {
    test("delivers", async () => {
        expect(await deliver()).toBe("Sent Successfully.");
        expect(requests).toBe(1);
    });

    test("checks the certificate of the service", async () => {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1";
        expect(await deliver()).toContain("certificate");
        expect(requests).toBe(0);
        await expectClosed();
    });

    test("a redirect is a failure", async () => {
        answer = "redirect";
        expect(await deliver()).toContain("Request failed with status code 301");
    });

    test("the request has the whole path of the endpoint", async () => {
        const request = requestTo("127.0.0.1");
        await Effect.runPromise(sendWebPush({ ...request, endpoint: `${request.endpoint}?key=value` }, undefined));
        expect(requestLine).toBe(`POST /push/${TOKEN}?key=value HTTP/1.1`);
    });

    test.each(["silence", "trickle"] as const)("a service that answers with %s is given up on", async (mode) => {
        answer = mode;
        expect(await deliver()).toBe("Error: timeout of 1000ms exceeded (code=ECONNABORTED)");
        await expectClosed();
    });

    test("a refusal names the status and not the endpoint", async () => {
        answer = "refuse";
        const failure = await deliver();
        expect(failure).toContain("Request failed with status code 410 (HTTP 410 Gone from 127.0.0.1:");
        expect(failure).not.toContain(TOKEN);
    });
});

function requestTo(host: string, port = service.port) {
    return webpush.generateRequestDetails(subscriptionTo(host, port), "x", {
        vapidDetails: { subject: "https://example.test", ...keys },
    });
}

/** Where a delivery can be when it is interrupted. */
const STAGES = [
    { stage: "the request for a tunnel", proxied: true, proxy: "silence", service: "accept", muted: false },
    { stage: "the TLS handshake", proxied: false, proxy: "connect", service: "accept", muted: true },
    { stage: "the TLS handshake in a tunnel", proxied: true, proxy: "mute", service: "accept", muted: false },
    { stage: "the wait for the answer", proxied: false, proxy: "connect", service: "silence", muted: false },
    { stage: "the wait for the answer in a tunnel", proxied: true, proxy: "connect", service: "silence", muted: false },
] as const;

for (const at of STAGES) {
    test(`an interruption ends ${at.stage} at once`, async () => {
        setDefaults({ timeout: 30_000 });
        proxyMode = at.proxy;
        answer = at.service;
        const interruption = new AbortController();
        const delivery = sendWebPush(
            requestTo(at.proxied ? "push.test" : "127.0.0.1", at.muted ? mute.port : service.port),
            at.proxied ? proxyAddress : undefined
        );
        const outcome = Effect.runPromise(delivery, { signal: interruption.signal }).then(
            () => "delivered",
            () => "failed"
        );
        await Bun.sleep(300);
        const interrupted = Date.now();
        interruption.abort();
        expect(await outcome).toBe("failed");
        expect(Date.now() - interrupted).toBeLessThan(1000);
        await expectClosed();
    });
}

test.each([
    { route: "direct", proxied: false },
    { route: "through a proxy", proxied: true },
])("an interruption right after the start leaves no connection open: $route", async ({ proxied }) => {
    setDefaults({ timeout: 30_000 });
    const interruption = new AbortController();
    const outcome = Effect.runPromise(
        sendWebPush(requestTo(proxied ? "push.test" : "127.0.0.1"), proxied ? proxyAddress : undefined),
        { signal: interruption.signal }
    ).then(
        () => "delivered",
        () => "failed"
    );
    queueMicrotask(() => interruption.abort());
    expect(await outcome).toBe("failed");
    // A connection that is opened late reaches the other side a moment later.
    await Bun.sleep(300);
    expect(requests).toBe(0);
    await expectClosed();
});

test("an interrupted delivery sends nothing", async () => {
    const outcome = Effect.runPromise(sendWebPush(requestTo("127.0.0.1"), undefined), {
        signal: AbortSignal.abort(),
    }).then(
        () => "delivered",
        () => "failed"
    );
    expect(await outcome).toBe("failed");
    await Bun.sleep(200);
    expect(requests).toBe(0);
    await expectClosed();
});

describe("through the notification proxy", () => {
    beforeEach(() => {
        process.env.notification_proxy = proxyAddress;
    });

    test("delivers, also to a host that NO_PROXY lists", async () => {
        process.env.NO_PROXY = "push.test";
        expect(await deliver("push.test")).toBe("Sent Successfully.");
        expect(tunnels).toEqual([
            {
                target: `push.test:${service.port}`,
                authorization: `Basic ${Buffer.from("owner:hunter2@secret").toString("base64")}`,
            },
        ]);
        expect(requests).toBe(1);
    });

    test("checks the certificate of the service", async () => {
        process.env.NODE_TLS_REJECT_UNAUTHORIZED = "1";
        expect(await deliver("push.test")).toContain("certificate");
        expect(requests).toBe(0);
        await expectClosed();
    });

    test.each(["https://push.test/send/token", "https://android.googleapis.com/gcm/send/token"])(
        "nothing is sent without valid keys of the server: %s",
        async (endpoint) => {
            for (const name of settings.keys()) {
                for (const key of [undefined, "", "not a key", "AAAA"]) {
                    const stored = new Map(settings);
                    stored.delete(name);
                    if (key !== undefined) {
                        stored.set(name, key);
                    }
                    expect(await deliver("push.test", stored, endpoint)).toMatch(/^Error: .*key/);
                }
            }
            expect(tunnels).toEqual([]);
            expect(requests).toBe(0);
            // The same endpoint is reached with valid keys.
            expect(await deliver("push.test", settings, endpoint)).toBe("Sent Successfully.");
            expect(requests).toBe(1);
        }
    );

    test("a proxy that does not answer is given up on", async () => {
        proxyMode = "silence";
        expect(await deliver("push.test")).toBe("Error: The proxy did not answer in time");
        await expectClosed();
    });

    test("the tunnel and the answer share one time limit", async () => {
        setDefaults({ timeout: 3000 });
        proxyMode = "slow";
        answer = "silence";
        const started = Date.now();
        expect(await deliver("push.test")).toBe("Error: timeout of 3000ms exceeded (code=ECONNABORTED)");
        // A limit for each part would take 5 s.
        expect(Date.now() - started).toBeLessThan(4500);
        await expectClosed();
    });

    test.each([
        ["contract-stub.test", "delivered"],
        ["push.test", "ERR_TLS_CERT_ALTNAME_INVALID"],
    ])("a trusted certificate counts only for its name: %s", async (host, result) => {
        const { endpoint, keys: browser } = subscriptionTo(host);
        const child = Bun.spawn(
            [
                process.execPath,
                path.join(import.meta.dirname, "web-push-delivery-client.ts"),
                endpoint,
                browser.p256dh,
                browser.auth,
                keys.publicKey,
                keys.privateKey,
                proxyAddress,
            ],
            { env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: certificateFile }, stdout: "pipe", stderr: "inherit" }
        );
        expect((await new Response(child.stdout).text()).trim()).toBe(result);
        expect(requests).toBe(result === "delivered" ? 1 : 0);
        await expectClosed();
    });

    test("nothing is sent after a delivery was given up on", async () => {
        proxyMode = "late";
        expect(await deliver("push.test")).toBe("Error: The proxy did not answer in time");
        await Bun.sleep(500);
        expect(requests).toBe(0);
        await expectClosed();
    });

    test.each(["silence", "trickle"] as const)("a service that answers with %s is given up on", async (mode) => {
        answer = mode;
        expect(await deliver("push.test")).toBe("Error: timeout of 1000ms exceeded (code=ECONNABORTED)");
        await expectClosed();
    });

    test("the errors have neither the login nor the endpoint", async () => {
        proxyMode = "refuse";
        const refused = await deliver("push.test");
        expect(refused).toBe("Error: The proxy refused the connection (HTTP 407)");
        proxyMode = "connect";
        answer = "refuse";
        const gone = await deliver("push.test");
        expect(gone).toContain("HTTP 410 Gone from push.test:");
        expect(gone).not.toContain(TOKEN);
    });
});
