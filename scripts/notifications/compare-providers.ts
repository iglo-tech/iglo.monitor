/**
 * Sends the same messages with the old and the rewritten code of a notification provider and compares everything that
 * leaves the process, and the text for the owner. It is for the rewrite in #117 and goes away with the old code.
 *
 *     bun scripts/notifications/compare-providers.ts webhook smtp
 *
 * Without names it compares all providers. Nothing reaches the network.
 */
import { $ } from "bun";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { RequestOptions } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { getPublicKey, nip19, Relay } from "nostr-tools";
import SMTPTransport from "nodemailer/lib/smtp-transport";
import nodemailer from "nodemailer";
import type { SMTPTransportOptions } from "nodemailer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import type { MailMessage } from "nodemailer/lib/mailer";
import webpush from "web-push";
import { NotificationProviderRegistry, sendNotification } from "@/server/notification-provider-registry";
import type { Message } from "@/server/notifications/message";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import type { StoredValue } from "@/server/services/settings-store";
import type { AlertStatus } from "@/server/status-change";
import { defaultAppConfig } from "@/../test/app-config";
import type { OutboundRequest } from "@/../test/integration-test/contracts/outbound-stub";
import type { EventTemplate, NostrEvent } from "nostr-tools";
import { httpProviders } from "@/../test/integration-test/contracts/providers";

/** The last commit with the old code of a provider. The later ones have the fixes of #412, #418 and #466. */
function oldCommitOf(type: string) {
    if (type === "Cellsynt") {
        return "bc374ed7";
    }
    if (["webhook", "smtp", "pushover"].includes(type)) {
        return "d9f6c59e";
    }
    if (type === "Webpush") {
        return "58d21899";
    }
    return ["nostr", "apprise"].includes(type) ? "dbe9159b" : "a161db2a";
}

/** The old code crashed on these answers. The new code fails too, with a text of ours, after the same requests. */
const OLD_CRASHES =
    /(?:In|evaluating) '(?:resp\.data\.filter\(|resp\.data\.response|resp\.data\.data|"error_code" in response\.data)/;
const RANDOM_COMBINATIONS = 400;

// oxlint-disable-next-line quality/no-unsafe-dictionary-type -- The comparison sets every setting to every kind of value.
type Settings = Record<string, unknown>;
type Registry = Pick<NotificationProviderRegistry, "get">;
type Reply = (request: OutboundRequest) => Response;
type Answer = { status: number; body: string; headers?: Record<string, string> };

const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const smtp = {
    smtpHost: "mail.test",
    smtpPort: 587,
    smtpSecure: false,
    smtpFrom: "from@mail.test",
    smtpTo: "to@mail.test",
};
const nostrKey = (byte: number) => new Uint8Array(32).fill(byte);
const nostr = {
    sender: nip19.nsecEncode(nostrKey(1)),
    recipients: [2, 3].map((byte) => nip19.npubEncode(getPublicKey(nostrKey(byte)))).join("\n"),
    relays: "wss://relay.test\nwss://relay2.test",
};
const vapid = webpush.generateVAPIDKeys();
interface StoredKeys {
    webpushPublicVapidKey: StoredValue;
    webpushPrivateVapidKey: StoredValue;
}
const vapidSettings = { webpushPublicVapidKey: vapid.publicKey, webpushPrivateVapidKey: vapid.privateKey };
const subscription = {
    endpoint: "https://push.test:8443/send/token?a=1",
    expirationTime: null,
    keys: {
        p256dh: crypto.createECDH("prime256v1").generateKeys("base64url"),
        auth: Buffer.alloc(16, 5).toString("base64url"),
    },
};
const { p256dh, auth: subscriptionAuth } = subscription.keys;
/** The library does not use the keys of the server for this address. */
const gcm = { ...subscription, endpoint: "https://android.googleapis.com/gcm/send/token" };
const wrongKeys = Object.keys(vapidSettings).flatMap((name) =>
    [null, "", "not a key", "AAAA", 5].map((value) => ({ ...vapidSettings, [name]: value }))
);
/** Configurations of the providers that do not use the shared HTTP client. */
const otherConfigurations: Array<[string, Settings, StoredKeys?]> = [
    ["smtp", smtp],
    ["smtp/old", { smtpHost: "mail.test", smtpPort: "465", smtpFrom: "from@mail.test", smtpTo: "to@mail.test" }],
    [
        "smtp/full",
        {
            ...smtp,
            smtpSecure: true,
            smtpIgnoreTLSError: true,
            smtpIgnoreSTARTTLS: true,
            smtpUsername: "user",
            smtpPassword: "pass",
            smtpCC: "cc@mail.test",
            smtpBCC: ["bcc@mail.test", "bcc2@mail.test"],
            smtpAdditionalHeaders: '{"X-Contract": "yes", "X-List": ["a", "b"]}',
            smtpDkimDomain: "mail.test",
            smtpDkimKeySelector: "selector",
            smtpDkimPrivateKey: privateKey,
            smtpDkimHashAlgo: "sha256",
            smtpDkimheaderFieldNames: "from:to",
            smtpDkimskipFields: "date",
            customSubject: " {{ name }}: {{ status }} ",
            customBody: "<b>{{ msg }}</b> {{ monitorJSON.url }}",
            htmlBody: true,
        },
    ],
    ["nostr", nostr],
    ["nostr/refused", { ...nostr, relays: "wss://refused.test" }],
    ["nostr/one-refused", { ...nostr, relays: "wss://relay.test\nwss://refused.test" }],
    ["nostr/login", { ...nostr, relays: "wss://login.test" }],
    ["nostr/closed", { ...nostr, relays: "wss://closed.test\nwss://relay.test" }],
    ["nostr/keys", { ...nostr, recipients: nostr.sender }],
    ["apprise", { appriseURL: "json://target.test", title: "Title; $(id)" }],
    ["apprise/minimal", { appriseURL: "json://target.test" }],
    ["Webpush", { subscription }],
    ["Webpush/ip", { subscription: { ...subscription, endpoint: "https://[2001:db8::1]/send" } }],
    ["Webpush/http", { subscription: { ...subscription, endpoint: "http://push.test/send" } }],
    ["Webpush/fcm", { subscription: { ...subscription, endpoint: "https://fcm.googleapis.com/fcm/send/token" } }],
    ["Webpush/no-address", { subscription: { ...subscription, endpoint: "push" } }],
    ["Webpush/no-endpoint", { subscription: { keys: subscription.keys } }],
    ["Webpush/no-keys", { subscription: { endpoint: subscription.endpoint } }],
    ["Webpush/no-auth", { subscription: { ...subscription, keys: { p256dh } } }],
    ["Webpush/short-auth", { subscription: { ...subscription, keys: { p256dh, auth: "AAAA" } } }],
    ["Webpush/wrong-key", { subscription: { ...subscription, keys: { p256dh: "AAAA", auth: subscriptionAuth } } }],
    ["Webpush/gcm", { subscription: gcm }],
    ...wrongKeys.flatMap((stored, index): Array<[string, Settings, StoredKeys]> => [
        [`Webpush/keys-${index}`, { subscription }, stored],
        [`Webpush/gcm-keys-${index}`, { subscription: gcm }, stored],
    ]),
];

const monitor = {
    id: 7,
    name: "Web & <shop>",
    description: null,
    path: ["Group", "Web & <shop>"],
    type: "http",
    url: "https://shop.test/page?a=1&b=2",
    hostname: null,
    port: null,
    tags: [
        { tag_id: 1, name: "team", value: "web", color: "#2563EB" },
        { tag_id: 2, name: "prod", value: "", color: "#DC2626" },
        { tag_id: 3, name: "old", value: null, color: "#DC2626" },
    ],
};
const heartbeat = {
    monitorID: 7,
    status: 0 as AlertStatus,
    time: "2026-01-02 03:04:05.678",
    msg: 'broken: 100% "it\'s" 🔴',
    ping: null,
    important: true,
    duration: 60,
    timezone: "Asia/Tokyo",
    timezoneOffset: "+09:00",
    localDateTime: "2026-01-02 12:04:05",
};
const up = { ...heartbeat, status: 1 as AlertStatus, msg: "fixed", ping: 12, lastDownTime: "2026-01-02 01:02:03.000" };
const port = { ...monitor, type: "port", url: "https://", hostname: "shop.test", port: 53 };
const messages: Array<Message> = [
    { text: "Contract Testing", monitor: null, heartbeat: null },
    { text: "[Web & <shop>] [🔴 Down] broken\nsecond line", monitor, heartbeat },
    { text: "[Web & <shop>] [✅ Up] fixed", monitor, heartbeat: up },
    {
        text: "[Port] [✅ Up] N/A",
        monitor: port,
        heartbeat: { ...up, msg: "N/A", ping: null, lastDownTime: undefined },
    },
    { text: "Domain name shop.test will expire in 5 days", monitor: null, heartbeat: null },
];

const failures: Array<Answer> = [
    { status: 403, body: "refused by the service" },
    { status: 400, body: '{"message": "no such chat"}' },
    { status: 429, body: "" },
    { status: 204, body: "" },
    { status: 200, body: "" },
    { status: 302, body: "", headers: { location: "https://elsewhere.test/" } },
    { status: 307, body: "", headers: { location: "/moved" } },
    { status: 0, body: "" },
];
const values = [
    undefined,
    null,
    "",
    " ",
    0,
    5,
    "5",
    "0x02",
    "text",
    true,
    false,
    "true",
    ["text"],
    ["one@mail.test", "two@mail.test"],
    { name: "Ops", address: "ops@mail.test" },
    [{ name: "Ops", address: "ops@mail.test" }, "two@mail.test"],
    {},
    { length: 1 },
    "{}",
    '{"a": 1}',
    "null",
];

// Everything that differs between two runs.
const now = Date.parse("2026-01-02T03:04:06.789Z");
Date.now = () => now;
globalThis.Date = new Proxy(Date, {
    construct: (target, args) => {
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- `Reflect` has no types.
        const date: Date = Reflect.construct(target, args.length === 0 ? [now] : args);
        return date;
    },
});
Math.random = () => 0.123456789;
Object.assign(globalThis.crypto, { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) });
Object.assign(crypto, { randomBytes: (size: number) => Buffer.alloc(size, 7), randomUUID: () => "random-uuid" });
const { createECDH } = crypto;
Object.assign(crypto, {
    createECDH(name: string) {
        const curve = createECDH(name);
        return Object.assign(curve, {
            generateKeys() {
                curve.setPrivateKey(Buffer.alloc(32, 1));
                return curve.getPublicKey();
            },
        });
    },
});
/** The connections of web push: the tunnel through a proxy, and the request itself. */
const request =
    (protocol: string) =>
    (
        { agent, signal, headers, ...options }: Omit<RequestOptions, "headers"> & { headers: object },
        respond?: (response: Readable) => void
    ) => {
        const exchange = new EventEmitter();
        const isTunnel = options.method === "CONNECT";
        const end = (body?: Buffer) => {
            const { Authorization, ...others } = { Authorization: undefined, ...headers };
            // The signature is another one each time.
            const authorization = String(Authorization).replace(/\.[\w-]+(?=, k=)/, ".<signature>");
            const content = body?.toString("base64");
            sent.push({ protocol, ...options, headers: { ...others, authorization }, body: content });
            queueMicrotask(() => {
                if (isTunnel) {
                    exchange.emit("connect", { statusCode: 200 }, new PassThrough());
                    return;
                }
                const { status, body: text } = typeof answer === "function" ? { status: 201, body: "" } : answer;
                if (status === 0) {
                    exchange.emit("error", Object.assign(new Error("Unable to connect"), { code: "ECONNREFUSED" }));
                    return;
                }
                const response = Object.assign(Readable.from([Buffer.from(text)]), { statusCode: status });
                respond?.(response);
            });
        };
        return Object.assign(exchange, { end, destroy() {} });
    };
Object.assign(http, { request: request("http") });
Object.assign(https, { request: request("https") });
syncBuiltinESMExports();
const wait = globalThis.setTimeout;
// Google Chat waits for minutes.
Object.assign(globalThis, {
    setTimeout: (run: () => void, delay = 0) => wait(run, delay >= 60_000 && delay <= 180_000 ? 0 : delay),
});
console.log = console.error = console.warn = console.info = () => {};

let sent: Array<unknown> = [];
let answer: Answer | ((url: string) => Response) = failures[0];

async function bytesOf(body: BodyInit | null | undefined) {
    if (body === null || body === undefined) {
        return body;
    }
    const request = new Response(body);
    const boundary = request.headers.get("content-type")?.match(/boundary=(.+)/)?.[1];
    const text = Buffer.from(await request.arrayBuffer()).toString("latin1");
    return [body.constructor.name, boundary ? text.replaceAll(boundary, "<boundary>") : text];
}

const stub = async (url: string | URL | Request, { signal, body, headers, ...options }: RequestInit = {}) => {
    sent.push({
        url: String(url),
        headers: headers && Symbol.iterator in headers ? [...headers] : headers,
        body: await bytesOf(body),
        hasSignal: Boolean(signal),
        ...options,
    });
    if (typeof answer === "function") {
        return answer(String(url));
    }
    if (answer.status === 0) {
        throw Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), {
            code: "ConnectionRefused",
        });
    }
    return new Response(answer.status === 204 ? null : answer.body, answer);
};
globalThis.fetch = Object.assign(stub, { preconnect: () => {} });

function loginOf(transport: SMTPTransport) {
    const auth = transport.getAuth({});
    const { user, pass } = (auth && auth.credentials) || {};
    return auth && { type: auth.type, method: auth.method, user, pass };
}

/** Lets the mail library do everything but connect, and records what it would do with the connection. */
const { createTransport } = nodemailer;
Object.assign(nodemailer, {
    createTransport(options: SMTPTransportOptions) {
        const transporter = createTransport(options);
        const { transporter: transport } = transporter;
        // oxlint-disable-next-line @nkzw/no-instanceof -- It narrows a class of the mail library.
        if (!(transport instanceof SMTPTransport)) {
            throw new TypeError("The comparison knows only SMTP");
        }
        Object.assign(transport, {
            send(mail: MailMessage, done: (error: Error | null, info?: { messageId?: string }) => void) {
                const { host, port: number, servername, secureConnection } = new SMTPConnection(transport.options);
                const { ignoreTLS, requireTLS, tls } = transport.options;
                const envelope = mail.message.getEnvelope();
                mail.message
                    .createReadStream()
                    .toArray()
                    .then(
                        (parts) => Buffer.concat(parts).toString("latin1"),
                        (error: unknown) => `No message: ${String(error)}`
                    )
                    .then((message) => {
                        const connection = {
                            host,
                            port: number,
                            servername,
                            secureConnection,
                            ignoreTLS,
                            requireTLS,
                            tls,
                        };
                        sent.push({ connection, auth: loginOf(transport), envelope, message });
                        done(null, {});
                    }, done);
            },
        });
        return transporter;
    },
});

/** A relay that does what its name says, without a connection. */
Object.assign(Relay.prototype, {
    connect(this: Relay) {
        sent.push({ connect: this.url });
        return this.url.includes("closed") ? Promise.reject(new Error("connection failed")) : Promise.resolve();
    },
    publish(this: Relay, event: NostrEvent) {
        sent.push({ publish: this.url, event });
        const needsLogin = this.url.includes("login") && !Object.hasOwn(this, "hasLogin");
        if (needsLogin) {
            Object.assign(this, { challenge: "challenge" });
        }
        return needsLogin || this.url.includes("refused") ? Promise.reject(new Error("refused")) : Promise.resolve("");
    },
    async auth(this: Relay, sign: (event: EventTemplate) => Promise<NostrEvent>) {
        const event = { kind: 22_242, created_at: 1, tags: [["challenge", "challenge"]], content: "" };
        sent.push({ auth: this.url, event: await sign(event) });
        Object.assign(this, { hasLogin: true });
        return "";
    },
    close(this: Relay) {
        sent.push({ close: this.url });
    },
});

/** Runs a program in place of Apprise, which fails for one address. */
const { spawn } = Bun;
Object.assign(Bun, {
    which: (name: string) => name,
    spawn([name, ...args]: Array<string>, options: Bun.SpawnOptions.OptionsObject<"ignore", "pipe", "pipe">) {
        sent.push({ program: name, args, isDetached: options.detached });
        return spawn(["sh", "-c", args.includes("text") ? "echo ERROR: refused; exit 1" : "echo Sent"], options);
    },
});

type OldCode = {
    NotificationProviderRegistry: new (...args: ConstructorParameters<typeof NotificationProviderRegistry>) => Registry;
    sendNotification: typeof sendNotification;
};

const show = (value: unknown) =>
    Bun.inspect(value, { depth: 20, sorted: true, compact: false }).replaceAll(/\n\s+at .*/g, "");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "compare-providers-"));
const names = process.argv.slice(2);
const started = performance.now();
const totals = { cases: 0, requests: 0, delivered: 0 };
/** Both fail, with another text, and no message leaves. That is fine if the setting could never work. */
const refusals = new Map<string, number>();
const crashes = new Map<string, number>();
const differences: Array<string> = [];
/** Values that only the new code refuses, because the schema of the settings does not have their type. */
const describeValue = (type: string, key: string, value: unknown) =>
    `${type}.${key} = ${Bun.inspect(value).replaceAll(/\s+/g, " ")}`;
const refusedValues = new Set<string>();
/** The same, and values that the old code refused for at least one kind of message. */
const wrongTypes = new Set<string>();
const SCHEMA_REFUSAL = "Error: A setting of the notification has the wrong type";

try {
    const allConfigurations: Array<{ name: string; config: Settings; reply?: Reply; stored?: StoredKeys }> = [
        ...[...httpProviders].map(([name, { config, answer: reply }]) => ({ name, config, reply })),
        ...otherConfigurations.map(([name, config, stored]) => ({ name, config, stored })),
    ];
    const configurations = allConfigurations.flatMap((configuration) => {
        const [type] = configuration.name.split("/");
        return names.length === 0 || names.includes(type) ? [{ ...configuration, type }] : [];
    });

    const missing = names.filter((name) => !configurations.some(({ type }) => type === name));
    if (missing.length > 0) {
        throw new Error(`No configuration for ${missing.join(", ")}. See docs/effect.md.`);
    }

    const oldCode = new Map<string, OldCode>();
    for (const commit of new Set(configurations.map(({ type }) => oldCommitOf(type)))) {
        const target = path.join(directory, commit);
        fs.mkdirSync(target);
        await $`git archive ${commit} src package.json tsconfig.json | tar -x -C ${target}`;
        fs.symlinkSync(path.resolve("node_modules"), path.join(target, "node_modules"));
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- The old module has the same exports.
        const old: OldCode = await import(path.join(target, "src/server/notification-provider-registry.ts"));
        oldCode.set(commit, old);
    }

    for (const [proxy, baseURL] of [
        [undefined, "https://monitor.test"],
        ["http://proxyUser8:proxyPass9@proxy.test:3128/", ""],
    ] as const) {
        // The old code reads the variable for every message.
        process.env.notification_proxy = proxy ?? "";
        // Slack and Rocket.Chat can store the address, and read it again for the same message.
        let storedURL: StoredValue = baseURL;
        const store = (type: string, values: Readonly<Record<string, StoredValue>>) => {
            sent.push({ type, values });
            storedURL = values.primaryBaseURL;
        };
        let storedKeys: StoredKeys = vapidSettings;
        const read = (key: string) => {
            const values = new Map<string, StoredValue>(Object.entries(storedKeys));
            return values.has(key) ? values.get(key) : storedURL;
        };
        const settings = {
            get: (key: string) => Promise.resolve(read(key)),
            setSettings: (type: string, values: Readonly<Record<string, StoredValue>>) =>
                Promise.resolve(store(type, values)),
        };
        const runtime = ManagedRuntime.make(
            Notifications.layer.pipe(
                Layer.provide(OutgoingHttp.layer),
                Layer.provide(
                    Layer.mock(SettingsStore, {
                        read: (key) => Effect.sync(() => read(key)),
                        setAll: (type, values) => Effect.sync(() => store(type, values)),
                    })
                ),
                Layer.provide(
                    Layer.succeed(AppConfig, {
                        ...defaultAppConfig,
                        notificationProxy: proxy === undefined ? undefined : Redacted.make(proxy),
                    })
                )
            )
        );
        const oldSenders = new Map(
            [...oldCode].map(([commit, old]) => [
                commit,
                {
                    registry: new old.NotificationProviderRegistry(settings, undefined, runtime),
                    send: old.sendNotification,
                },
            ])
        );
        const newSender = {
            registry: new NotificationProviderRegistry(settings, undefined, runtime),
            send: sendNotification,
        };

        /** `changed` names the only setting that is not as configured. */
        const compare = async (type: string, config: Settings, message: Message, changed?: string) => {
            const results: Array<{ outcome: { reply: unknown } | { error: string }; requests: Array<unknown> }> = [];
            const oldSender = oldSenders.get(oldCommitOf(type));
            if (!oldSender) {
                throw new Error(`The old code of ${type} is not loaded`);
            }
            for (const { registry, send } of [oldSender, newSender]) {
                sent = [];
                storedURL = baseURL;
                const { text, monitor: m, heartbeat: h } = structuredClone(message);
                const outcome = await send(registry, { type, ...structuredClone(config) }, text, m, h).then(
                    // The old PagerTree returns nothing if there is nothing to send.
                    (reply: unknown) => ({ reply: reply ?? "No action required" }),
                    (error: unknown) => ({ error: String(error) })
                );
                results.push({ outcome, requests: sent });
            }
            const [before, after] = results;
            totals.cases++;
            totals.requests += before.requests.length;
            totals.delivered += "reply" in before.outcome ? 1 : 0;
            if (Bun.deepEquals(before, after, true) && show(before) === show(after)) {
                return;
            }
            const isRefusedBySchema = "error" in after.outcome && after.outcome.error === SCHEMA_REFUSAL;
            if (isRefusedBySchema && changed) {
                wrongTypes.add(describeValue(type, changed, config[changed]));
            }
            if (
                "error" in before.outcome &&
                "error" in after.outcome &&
                (before.requests.length + after.requests.length === 0 ||
                    (isRefusedBySchema && show(before.requests) === show(after.requests)))
            ) {
                const change = `${type}: ${before.outcome.error} -> ${after.outcome.error}`;
                refusals.set(change, (refusals.get(change) ?? 0) + 1);
                return;
            }
            if (
                "error" in before.outcome &&
                "error" in after.outcome &&
                OLD_CRASHES.test(before.outcome.error) &&
                Bun.deepEquals(before.requests, after.requests, true)
            ) {
                const change = `${type}: ${before.outcome.error} -> ${after.outcome.error}`;
                crashes.set(change, (crashes.get(change) ?? 0) + 1);
                return;
            }
            if (isRefusedBySchema) {
                if (changed) {
                    refusedValues.add(describeValue(type, changed, config[changed]));
                    return;
                }
                if (Object.entries(config).some(([key, value]) => wrongTypes.has(describeValue(type, key, value)))) {
                    return;
                }
            }
            differences.push(`${type} ${show(config)}\n${message.text}\nOLD ${show(before)}\nNEW ${show(after)}`);
        };

        for (const { name, type, config, reply: success, stored } of configurations) {
            storedKeys = stored ?? vapidSettings;
            const respond =
                success ??
                (() => Response.json({ ok: true, success: true, code: 200, avatar: name.length % 2 ? 1 : null }));
            const delivered = (url: string) => respond({ url, method: "", headers: {}, body: "" });
            answer = delivered;
            for (const message of messages) {
                await compare(type, config, message);
            }
            for (const failure of failures) {
                answer = failure;
                await compare(type, config, messages[1]);
            }
            answer = delivered;
            // Every setting that any configuration of this provider has, with every kind of value.
            const siblings = configurations.filter((other) => other.type === type);
            const candidates = (key: string) => {
                const configured = siblings.map((other) => other.config[key]);
                // A list of one is the same text for much of the old code.
                return [...values, ...configured, ...configured.map((value) => [value])];
            };
            const keys = [...new Set(siblings.flatMap((other) => Object.keys(other.config)))];
            const change = (settings: Settings, key: string, value: unknown) => {
                const { [key]: _old, ...rest } = settings;
                return value === undefined ? rest : { ...rest, [key]: value };
            };
            for (const key of keys) {
                for (const [index, value] of candidates(key).entries()) {
                    await compare(type, change(config, key, value), messages[0], key);
                    await compare(type, change(config, key, value), messages[1 + (index % 4)], key);
                }
            }
            // A few settings changed at once. The choice is the same in every run.
            const pick = <T>(list: Array<T>, seed: number) =>
                list[Number(BigInt(Bun.hash(`${name} ${seed}`)) % BigInt(list.length))];
            for (let index = 0; index < (names.length === 0 ? 0 : RANDOM_COMBINATIONS); index++) {
                let settings: Settings = config;
                for (let count = 0; count < 4; count++) {
                    const key = pick(keys, index * 10 + count);
                    settings = change(settings, key, pick(candidates(key), index * 1000 + count));
                }
                await compare(type, settings, pick(messages, index));
            }
        }
        await runtime.dispose();
    }
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}

const print = (text: string) => process.stdout.write(`${text}\n`);
for (const difference of differences.slice(0, 10)) {
    print(`${difference}\n`);
}
for (const [change, count] of refusals) {
    print(`Refused with another text, ${count} times: ${change}`);
}
for (const [change, count] of crashes) {
    print(`Another text for a crash of the old code, ${count} times: ${change}`);
}
for (const value of refusedValues) {
    print(`Only the new code refuses ${value}`);
}
const seconds = ((performance.now() - started) / 1000).toFixed(0);
print(
    `${totals.cases} messages (${totals.delivered} delivered, ${totals.requests} requests) in ${seconds} s, ${differences.length} different`
);
process.exit(differences.length === 0 ? 0 : 1);
