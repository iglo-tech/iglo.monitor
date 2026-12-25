import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import net from "node:net";
import util from "node:util";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import type { Fields, Json } from "@/../test/integration-test/contracts/harness";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";
import { httpProviders } from "@/../test/integration-test/contracts/providers";
import { HttpClientError, request } from "@/server/http-client";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";
import { DeliveryError, describeDeliveryError } from "@/server/notification-error";
import type { HeartbeatDetails } from "@/server/notifications/message";

dayjs.extend(utc);
dayjs.extend(timezone);

const primaryBaseURL = "https://monitor.test";
const registry = testRegistry({ primaryBaseURL, timeout: 1000 });
const SECRET = "fixtureSecret7";
// What the owner wrote or watches is private as well, and a service gets it in the request.
const MESSAGE = "messageMarker4";
const MONITOR = "monitorMarker5";
const BODY = "bodyMarker6";
const PRIVATE = [SECRET, MESSAGE, MONITOR, BODY];

const monitor = {
    id: 1,
    name: "Shop",
    type: "http",
    url: `https://${MONITOR}.test/status?view=${MONITOR}`,
    pathName: "Shop",
    tags: [],
};
const heartbeat: HeartbeatDetails = {
    monitorID: 1,
    status: 0,
    msg: `${BODY} is broken`,
    time: "2026-01-01 00:00:00",
    localDateTime: "2026-01-01 00:00:00",
    timezone: "UTC",
};

async function failureOf(notification: Fields, providers = registry) {
    let failure: unknown;
    try {
        await sendNotification(
            providers,
            { name: "Alerts", ...notification },
            `[Shop] ${MESSAGE} is down`,
            structuredClone(monitor),
            structuredClone(heartbeat)
        );
    } catch (error) {
        failure = error;
    }
    return failure;
}

/** Everything that a log, `error.log` or a reply makes of an error. */
const printed = (error: unknown) =>
    [
        error instanceof Error ? `${error.message}\n${error.stack}` : "",
        Bun.inspect(error, { depth: 10 }),
        util.format(error),
        JSON.stringify(error),
    ].join("\n");

function expectNothingPrivate(error: unknown) {
    expect(error).toBeInstanceOf(Error);
    const text = printed(error);
    const encoded = (text.match(/[\w+/]{16,}={0,2}/g) ?? []).map((part) => Buffer.from(part, "base64").toString());
    for (const marker of PRIVATE) {
        expect([text, ...encoded].join("\n")).not.toContain(marker);
    }
}

/** The system never hands out port 1, so no other test can listen on it. */
function closedPort() {
    return 1;
}

describe("a failed delivery over a real connection", () => {
    const servers: Array<{ stop: (force: boolean) => Promise<void> }> = [];
    let ports: Record<"refused" | "timeout" | "tls" | "redirect" | "loop" | "status" | "echo", number>;

    const serve = (fetch: (request: Request) => Response | Promise<Response>, tls?: Bun.TLSOptions) => {
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch, tls });
        servers.push(server);
        return Number(server.port);
    };

    beforeAll(() => {
        ports = {
            refused: closedPort(),
            timeout: serve(() => new Promise(() => {})),
            tls: serve(() => new Response(), stubCertificate),
            redirect: serve((incoming) => Response.redirect(`${incoming.url}/moved`, 302)),
            loop: serve((incoming) => Response.redirect(incoming.url, 307)),
            status: serve((incoming) => {
                const { pathname, search } = new URL(incoming.url);
                return new Response(`Cannot POST ${pathname}${search}`, { status: 404 });
            }),
            echo: serve(async (incoming) =>
                Response.json(
                    {
                        reason: "invalid payload",
                        url: incoming.url,
                        headers: Object.fromEntries(incoming.headers),
                        body: await incoming.text(),
                    },
                    { status: 400 }
                )
            ),
        };
    });

    afterAll(async () => {
        await Promise.all(servers.map((server) => server.stop(true)));
    });

    const address = `/hooks/${SECRET}/send?key=${SECRET}`;
    const providers: Array<[string, (origin: string) => Fields]> = [
        [
            "webhook",
            (origin) => ({
                type: "webhook",
                httpMethod: "post",
                webhookContentType: "json",
                webhookURL: origin.replace("://", `://user:${SECRET}@`) + address,
                webhookAdditionalHeaders: JSON.stringify({ "X-Api-Key": SECRET }),
            }),
        ],
        ["slack", (origin) => ({ type: "slack", slackwebhookURL: origin + address, slackchannel: "#alerts" })],
        ["discord", (origin) => ({ type: "discord", discordWebhookUrl: origin + address })],
        [
            "telegram",
            (origin) => ({
                type: "telegram",
                telegramServerUrl: origin,
                telegramBotToken: SECRET,
                telegramChatID: "1",
            }),
        ],
        ["gotify", (origin) => ({ type: "gotify", gotifyserverurl: origin, gotifyapplicationToken: SECRET })],
        [
            "ntfy",
            (origin) => ({
                type: "ntfy",
                ntfyserverurl: origin,
                ntfytopic: SECRET,
                ntfyAuthenticationMethod: "usernamePassword",
                ntfyusername: "me",
                ntfypassword: SECRET,
            }),
        ],
    ];

    describe.each(providers)("provider %#", (_name, configure) => {
        const failures: Array<[string, () => string, string]> = [
            ["a refused connection", () => `http://127.0.0.1:${ports.refused}`, "Unable to connect"],
            ["an unknown host name", () => "http://host.invalid", ""],
            ["a timeout", () => `http://127.0.0.1:${ports.timeout}`, "timeout of 1000ms exceeded"],
            ["an untrusted certificate", () => `https://127.0.0.1:${ports.tls}`, ""],
            ["a redirect", () => `http://127.0.0.1:${ports.redirect}`, "redirected"],
            ["a redirect loop", () => `http://127.0.0.1:${ports.loop}`, "redirected too many times"],
            ["a status with a text", () => `http://127.0.0.1:${ports.status}`, "404 Not Found"],
            ["a status with JSON", () => `http://127.0.0.1:${ports.echo}`, "invalid payload"],
        ];

        test.each(failures)("%s", async (_failure, origin, reason) => {
            const error = await failureOf(configure(origin()));

            expectNothingPrivate(error);
            expect(String(error)).toContain(reason);
            expect(String(error).length).toBeGreaterThan("Error: ".length);
        });

        test("names the status and the host", async () => {
            const message = String(await failureOf(configure(`http://127.0.0.1:${ports.status}`)));

            expect(message).toContain("404");
            expect(message).toContain(`127.0.0.1:${ports.status}`);
        });
    });

    test("an HTTP client error keeps its response for the caller only", async () => {
        const error: unknown = await request({ url: `http://127.0.0.1:${ports.status}${address}` }).catch(
            (error_: unknown) => error_
        );

        expectNothingPrivate(new Error("wrapper", { cause: error }));
        expect(error).toMatchObject({ response: { status: 404 } });
    });
});

describe("a proxy that repeats the login", () => {
    const USER = "proxyUser8";
    // The address has it percent-encoded.
    const PASSWORD = "proxy pa/ss@9";
    const login = Buffer.from(`${USER}:${PASSWORD}`).toString("base64");
    const repeated = `denied for ${USER} with ${PASSWORD}`;
    let proxy: net.Server;
    let status = 407;
    let reply = repeated;

    beforeAll(async () => {
        proxy = net.createServer((socket) => {
            socket.on("error", () => {});
            socket.once("data", (chunk) => {
                expect(chunk.toString()).toContain(login);
                const type = "Content-Type: text/plain\r\nConnection: close";
                socket.end(`HTTP/1.1 ${status} Refused\r\n${type}\r\nContent-Length: ${reply.length}\r\n\r\n${reply}`);
            });
        });
        await new Promise<void>((resolve) => {
            proxy.listen(0, "127.0.0.1", resolve);
        });
    });

    afterEach(() => {
        delete process.env.notification_proxy;
    });

    afterAll(() => {
        proxy.close();
    });

    /** PagerTree has the old code, Webhook the new one. */
    const providers: Array<[string, (origin: string) => Fields]> = [
        ["PagerTree", (origin) => ({ type: "PagerTree", pagertreeIntegrationUrl: origin })],
        ["webhook", (origin) => ({ type: "webhook", webhookURL: origin, webhookContentType: "json" })],
    ];

    async function refusalOf(notification: Fields, scheme = "http://") {
        const address = `${scheme}${USER}:${encodeURIComponent(PASSWORD)}@127.0.0.1:${portOf(proxy)}`;
        process.env.notification_proxy = address;
        const error = await failureOf(
            notification,
            testRegistry({ primaryBaseURL, notificationProxy: address, timeout: 1000 })
        );
        expect(printed(error)).not.toContain(USER);
        expect(printed(error)).not.toContain(PASSWORD);
        expect(printed(error)).not.toContain(encodeURIComponent(PASSWORD));
        expect(printed(error)).not.toContain(login);
        return String(error);
    }

    describe.each(providers)("%s", (_name, configure) => {
        test("refuses a request without encryption", async () => {
            [status, reply] = [407, "no such account"];
            expect(await refusalOf(configure("http://service.test/hook"))).toBe(
                "Error: The proxy refused the request (HTTP 407) (code=ERR_PROXY_REFUSED)"
            );
        });

        test("refuses a connection", async () => {
            [status, reply] = [407, repeated];
            expect(await refusalOf(configure("https://service.test/hook"))).toBe(
                "Error: The proxy refused the connection (HTTP 407) (code=ERR_PROXY_TUNNEL)"
            );
        });

        test.each([
            ["the user name", `denied for ${USER}`],
            ["the password", `denied with ${PASSWORD}`],
            ["the encoded password", `denied with ${encodeURIComponent(PASSWORD)}`],
            ["the header", `denied: ${login}`],
        ])("answers with %s", async (_part, text) => {
            [status, reply] = [502, text];
            const message = await refusalOf(configure("http://service.test/hook"));
            expect(message).toContain("(HTTP 502 Bad Gateway from service.test)");
            expect(message).not.toContain("denied");
        });

        test("has an address without a scheme", async () => {
            [status, reply] = [407, repeated];
            expect(await refusalOf(configure("http://service.test/hook"), "")).toContain(
                "The proxy refused the request"
            );
            expect(await refusalOf(configure("https://service.test/hook"), "")).toContain(
                "The proxy refused the connection"
            );
        });

        test("answers without the login", async () => {
            [status, reply] = [502, "no route"];
            expect(await refusalOf(configure("http://service.test/hook"))).toContain("no route");
        });
    });
});

test.each([
    "operator:pass#word@host.invalid:3128",
    "http://operator:pass#word@host.invalid:3128",
    "operator:12#word@host.invalid:3128",
    "http://operator@:3128",
])("a proxy address that is not valid: %s", async (address) => {
    process.env.notification_proxy = address;
    const providers = testRegistry({ primaryBaseURL, notificationProxy: address, timeout: 1000 });
    for (const type of ["PagerTree", "webhook"]) {
        const settings = { pagertreeIntegrationUrl: "http://service.test/", webhookURL: "http://service.test/" };
        const error = printed(await failureOf({ type, ...settings }, providers));
        expect(error).not.toContain("operator");
        expect(error).not.toContain("word");
    }
    delete process.env.notification_proxy;
});

const replyOf = (text: Json) => describeError(new DeliveryError("Refused", { message: text }));

describe("a short login for the proxy", () => {
    afterEach(() => {
        delete process.env.notification_proxy;
        delete process.env.HTTPS_PROXY;
    });

    test.each([
        ["me:abc", "denied: abc"],
        ["me:abc", "denied: ABC"],
        ["me:abc", "no me here"],
        ["me:x%2Fy", "denied: x/y"],
        ["me:x%2Fy", "denied: x%2Fy"],
        ["u:p", "denied: dTpw"],
        ["u", "denied: dTo="],
        [":abc", "denied: abc"],
        ["me:+++", "denied: +++"],
        ["me:%2B%2B%2B", "denied: +++"],
        ["me:%2B%2B%2B", "denied: %2B%2B%2B"],
        ["me:+%20+", "denied: + +"],
    ])("%s hides the answer %s", (login, text) => {
        process.env.notification_proxy = `http://${login}@proxy.test:3128`;
        expect(replyOf(text)).toBe("Refused");
        process.env.notification_proxy = `${login}@proxy.test:3128`;
        expect(replyOf(text)).toBe("Refused");
        delete process.env.notification_proxy;
        expect(replyOf(text)).toBe(`Refused: ${text}`);
        process.env.HTTPS_PROXY = `http://${login}@proxy.test:3128`;
        expect(replyOf(text)).toBe("Refused");
    });

    // Whatever a provider or a library throws, only our own texts and the status stay.
    test.each<[string, unknown, string]>([
        ["a text", "denied: abc", "The delivery failed"],
        ["a part of the answer", { message: "denied: abc", code: "abc" }, "The delivery failed"],
        [
            "an answer that looks like an error",
            { message: "no", responseCode: 123, response: { status: 456 }, stack: "no\n    at abc" },
            "no",
        ],
        ["an error", new Error("denied: abc"), "The delivery failed"],
        ["a code", Object.assign(new Error("Refused"), { code: "abc" }), "Refused"],
        ["a cause", new Error("Refused", { cause: new Error("denied: abc") }), "Refused"],
        [
            "one of many causes",
            new AggregateError([new Error("denied: abc"), new Error("no route")], "Refused"),
            "Refused - caused by: no route",
        ],
        [
            "a mail server",
            Object.assign(new Error("denied: abc"), { responseCode: 535 }),
            "The delivery failed (SMTP 535)",
        ],
    ])("is hidden in %s", (_name, thrown, expected) => {
        process.env.notification_proxy = "http://me:abc@proxy.test:3128";
        expect(describeError(thrown)).toBe(expected);
        const nothing = { notification: {}, message: "", monitor: null, heartbeat: null };
        expect(describeDeliveryError(thrown, nothing).stack).not.toContain("abc");
    });

    test("does not hide our own text", () => {
        process.env.notification_proxy = "http://request:e@proxy.test:3128";
        const error = new HttpClientError("Invalid redirect URL", null, "ERR_INVALID_REDIRECT");
        expect(describeError(error)).toBe("Invalid redirect URL (code=ERR_INVALID_REDIRECT)");
    });

    test("does not hide another answer", () => {
        process.env.notification_proxy = "http://me:abc@proxy.test:3128";
        expect(replyOf("no such channel")).toBe("Refused: no such channel");
        process.env.notification_proxy = "http://proxy.test:3128";
        process.env.HTTPS_PROXY = "http://me:abc@proxy.test:3128";
        expect(replyOf("denied: abc")).toBe("Refused: denied: abc");
    });
});

const listenSmtp = (answer: (line: string) => string | undefined) =>
    new Promise<net.Server>((resolve) => {
        const server = net.createServer((socket) => {
            socket.on("error", () => {});
            socket.write("220 fixture ESMTP\r\n");
            socket.on("data", (chunk) => {
                for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
                    const reply = line.startsWith("EHLO") ? "250-fixture\r\n250 AUTH LOGIN PLAIN" : answer(line);
                    if (reply) {
                        socket.write(`${reply}\r\n`);
                    }
                }
            });
        });
        server.listen(0, "127.0.0.1", () => resolve(server));
    });
const portOf = (server: net.Server) => {
    const address = server.address();
    return typeof address === "object" && address ? address.port : 0;
};
const smtpConfig = (port: number, host = "127.0.0.1") => ({
    type: "smtp",
    smtpHost: host,
    smtpPort: port,
    smtpUsername: "sender@mail.test",
    smtpPassword: SECRET,
    smtpFrom: "sender@mail.test",
    smtpTo: "owner@mail.test",
});

describe("a mail server", () => {
    test("a refused login", async () => {
        const server = await listenSmtp((line) => `535 5.7.8 rejected ${line}`);
        const error = await failureOf(smtpConfig(portOf(server)));
        server.close();

        expectNothingPrivate(error);
        expect(String(error)).toContain("(code=EAUTH) (SMTP 535)");
    });

    test("a refused login with a reason", async () => {
        const server = await listenSmtp(() => "535 5.7.8 mailbox is locked");
        const error = await failureOf(smtpConfig(portOf(server)));
        server.close();

        expect(String(error)).toContain("535 5.7.8 mailbox is locked");
    });

    test("a server that cannot be reached", async () => {
        const server = await listenSmtp(() => undefined);
        const port = portOf(server);
        server.close();

        expectNothingPrivate(await failureOf(smtpConfig(port)));
        expectNothingPrivate(await failureOf(smtpConfig(25, "host.invalid")));
    });

    test("a server without TLS", async () => {
        const server = await listenSmtp(() => undefined);
        const error = await failureOf({ ...smtpConfig(portOf(server)), smtpSecure: true });
        server.close();

        expectNothingPrivate(error);
    });
});

test("a sender key that cannot be decoded", async () => {
    const error = await failureOf({ type: "nostr", sender: SECRET, recipients: "npub1", relays: "ws://127.0.0.1:1" });

    expectNothingPrivate(error);
    expect(String(error)).toContain("private key of the sender");
});

const describeError = (error: unknown, notification: Fields = {}) =>
    describeDeliveryError(error, { notification, message: "Shop is down", monitor: null, heartbeat: null }).message;
const answer = (data: unknown, status = 400) =>
    Object.assign(new DeliveryError("Request failed"), { response: { status, url: "https://api.test/x", data } });

test("the reported error has only a message and a stack", () => {
    const original = Object.assign(new Error("outer", { cause: new Error(`inner ${SECRET}`) }), {
        config: { url: `https://x.test/${SECRET}` },
        response: { status: 500, url: `https://x.test/${SECRET}`, data: { reason: "quota", nested: [SECRET] } },
    });
    const delivery = { notification: { apiKey: SECRET }, message: "", monitor: null, heartbeat: null };
    const error = describeDeliveryError(original, delivery);

    expectNothingPrivate(error);
    expect(error.message).toBe("outer (HTTP 500 Internal Server Error from x.test): quota");
    expect(error.stack).toContain("notification-error.test.ts");
});

test("the stack has only frames", () => {
    const original = new Error(`one ${SECRET}\n${SECRET} two`);
    original.message = "one";

    expect(
        describeDeliveryError(original, { notification: {}, message: "", monitor: null, heartbeat: null }).stack
    ).toMatch(/^Error: one(\n\s+at .*)+$/);
});

test("an invalid header name is reported without the name", async () => {
    const error = await failureOf({
        type: "webhook",
        httpMethod: "post",
        webhookContentType: "json",
        webhookURL: "http://127.0.0.1:1",
        webhookAdditionalHeaders: JSON.stringify({ [`X ${SECRET}`]: "a" }),
    });

    expectNothingPrivate(error);
    expect(String(error)).toContain("Invalid header name");
});

test.each<[string, unknown, string]>([
    ["a field", { message: "chat not found" }, ": chat not found"],
    ["a nested field", { error: { code: 5, message: "quota" } }, ": quota"],
    ["a field in camel case", { error: "Unauthorized", errorDescription: "Invalid token." }, ": Invalid token."],
    ["a list", { errors: [{ detail: "bad address" }, { detail: "second" }] }, ": bad address"],
    ["JSON as text", '{"errmsg":"expired"}', ": expired"],
    ["a plain text", "invalid_payload\n", ": invalid_payload"],
    ["no known field", { url: "https://api.test/x", body: "text" }, ""],
    ["a page", "<html>Not found</html>", ""],
    ["a long text", "word ".repeat(200), ""],
    ["a long JSON text", `{"message":"short","rest":"${"x".repeat(20_000)}"}`, ""],
    ["nothing", undefined, ""],
])("from %s it takes a short message at most", (_name, data, shown) => {
    expect(describeError(answer(data))).toBe(`Request failed (HTTP 400 Bad Request from api.test)${shown}`);
});

test("one private value leaves out the whole message of the service", () => {
    const text = describeError(answer({ message: `The key ${SECRET} is not valid for this account` }), { key: SECRET });

    expect(text).toBe("Request failed (HTTP 400 Bad Request from api.test)");
});

test("its own text is never changed by a value that looks like it", () => {
    const settings = { password: "Request", apiKey: "failed", token: "400", secret: "test" };

    expect(describeError(answer(null), settings)).toBe("Request failed (HTTP 400 Bad Request from api.test)");
});

const refused = (address: string) =>
    Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED" });

test("a code and causes are shown", () => {
    const list = new AggregateError([refused("127.0.0.1:1"), refused("::1:1")], "All attempts failed");

    const shown =
        " - caused by: connect ECONNREFUSED 127.0.0.1:1 (code=ECONNREFUSED); connect ECONNREFUSED ::1:1 (code=ECONNREFUSED)";
    expect(describeError(list)).toBe(`All attempts failed${shown}`);
    expect(describeError(new Error("Request failed", { cause: list }))).toBe(`Request failed${shown}`);
    expect(describeError(new Error("outer", { cause: new Error("inner") }))).toBe("outer - cause: inner");

    const many = new AggregateError(Array.from({ length: 50 }, (_, index) => new Error(`cause ${index}`)));
    expect(describeError(many)).toEndWith("cause 3; cause 4");
});

test("any thrown value gives an error", () => {
    const cyclic = { message: [new Object()] };
    cyclic.message[0] = cyclic;
    const hostile = new Proxy(
        {},
        {
            getOwnPropertyDescriptor() {
                throw new Error(SECRET);
            },
        }
    );

    expect(describeError(answer(cyclic))).toBe("Request failed (HTTP 400 Bad Request from api.test)");
    for (const thrown of [undefined, null, 5, Object.create(null), hostile]) {
        expect(describeError(thrown)).toBe("The delivery failed");
    }
    expect(describeError("only a text")).toBe("only a text");
});

/** Replaces every value that identifies or authorizes the owner, and adds a secret to the path and query of addresses. */
function withSecrets(name: string, value: Json): Json {
    if (typeof value === "string" && /^https?:/.test(value)) {
        const url = new URL(value);
        url.pathname += `/${SECRET}`;
        url.searchParams.set("extra", SECRET);
        return url.href;
    }
    if (
        typeof value === "string" &&
        /token|key|secret|pass|auth|login|user|sid/i.test(name) &&
        !/^ntfyAuth/.test(name)
    ) {
        return SECRET;
    }
    return value;
}

const answers: Array<[string, (url: string, init: RequestInit) => Response]> = [
    ["text", (url) => new Response(`Cannot POST ${url.slice(new URL(url).origin.length)}`, { status: 404 })],
    [
        "a message field",
        (url, init) => Response.json({ message: `No route ${url}`, body: init.body?.toString() }, { status: 400 }),
    ],
    [
        "a message field with the body",
        (_url, init) => Response.json({ error: { message: `Invalid: ${init.body?.toString()}` } }, { status: 400 }),
    ],
    [
        "JSON",
        (url, init) =>
            Response.json(
                { url, headers: Array.from(new Headers(init.headers)), body: init.body?.toString() },
                { status: 500 }
            ),
    ],
];

describe.each(answers)("the error after an answer in %s has nothing private of", (_part, respond) => {
    test.each(Array.from(httpProviders))("%s", async (name, { config }) => {
        const settings = Object.entries(config).map(([key, value]) => [key, withSecrets(key, value)]);
        using fetch = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(
                (input: string | URL | Request, init: RequestInit = {}) => {
                    const url = new Request(input).url;
                    const response = respond(url, init);
                    Object.defineProperty(response, "url", { value: url });
                    return Promise.resolve(response);
                },
                { preconnect: globalThis.fetch.preconnect }
            )
        );

        const error = await failureOf({ ...Object.fromEntries(settings), type: name.split("/")[0] });

        expect(fetch).toHaveBeenCalled();
        expectNothingPrivate(error);
    });
});

test.each([
    "Unknown header vapid t=abc123, k=BPublicKey",
    "Unknown field token_eyJ0eXAiOiJKV1QifQ.eyJhdWQiOiJ4In0.c2lnbmF0dXJl",
    "Unknown token eyJ0eXAiOiJKV1QifQ.eyJhdWQiOiJ4In0.c2lnbmF0dXJl",
])("a reply that repeats a signed token is left out: %s", (message) => {
    expect(describeError(answer({ message }))).toBe("Request failed (HTTP 400 Bad Request from api.test)");
});
