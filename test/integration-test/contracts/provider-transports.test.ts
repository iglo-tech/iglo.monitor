import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
    createDecipheriv,
    createECDH,
    createPublicKey,
    generateKeyPairSync,
    hkdfSync,
    randomBytes,
    verify,
} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19, nip59, verifyEvent } from "nostr-tools";
import type { Event } from "nostr-tools";
import { ContractServer, number, record, string, until } from "./harness";
import type { Client, Fields, Json } from "./harness";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import { domainAnswers, localPorts, defaultAnswer, notificationOf, recordings, stable } from "./provider-recording";
import { httpProviders } from "./providers";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
/** The server under test reads the certificate of a monitor without its proxy, so the monitor needs a local address. */
let secure: Bun.Server<undefined>;
let since = 0;

beforeAll(async () => {
    since = Date.now();
    ({ server, client } = await ContractServer.startWithAdmin({
        programs: {
            apprise:
                'printf "%s\n" "$@" > "$HOME/apprise.log"; case "$*" in *refused*) echo "ERROR: refused"; exit 1;; *silent*) ;; *) echo Sent;; esac',
        },
    }));
    secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response("ok") });
    localPorts.add(Number(secure.port));
    server.outbound.respond = ({ url }) => domainAnswers.get(url)?.() ?? new Response("", { status: 503 });
    await client.request("setSettings", { tlsExpiryNotifyDays: [1_000_000] }, "");
});

afterAll(async () => {
    await server?.dispose();
    await secure?.stop(true);
});

const send = (type: string, config: Fields) =>
    client.request("testNotification", { name: "Contract", type, ...config });

/**
 * Sends every kind of message that the app has: a test, a down and an up alert, and one for a certificate and a domain.
 * Returns the reply to the test.
 */
async function sendAll(type: string, config: Fields, afterEach = () => {}) {
    const reply = await send(type, config);
    expect(reply).toMatchObject({ ok: true });
    afterEach();
    const notification = record(await client.request("addNotification", { name: "Contract", type, ...config }, null));
    const id = number(notification.id);
    const add = async (values: Fields) =>
        expect(
            await client.request(
                "add",
                monitorPayload({ name: type, interval: 3600, ...values, notificationIDList: { [id]: true } })
            )
        ).toMatchObject({ ok: true });
    const pushToken = `${type}-${id}`;
    await add({ type: "push", pushToken });
    const lastDelivery = () =>
        server.row("SELECT last_notification_at AS time FROM monitor_notification WHERE notification_id = ?", id).time;
    for (const query of ["status=up", "status=down&msg=broken", "status=up&msg=fixed"]) {
        const before = lastDelivery();
        const response = await fetch(`${server.url}/api/push/${pushToken}?${query}`);
        expect(await response.json()).toEqual({ ok: true });
        if (query !== "status=up") {
            expect(lastDelivery()).not.toBe(before);
            afterEach();
        }
    }
    for (const values of [
        { url: `https://localhost:${secure.port}/`, expiryNotification: true },
        { url: "http://example.com/", domainExpiryNotification: true },
    ]) {
        const alerts = () => server.query("SELECT id FROM notification_sent_history").length;
        const before = alerts();
        await add(values);
        await until(() => alerts() > before, "the alert was not recorded");
        afterEach();
    }
    return reply;
}

/** The texts of these messages, without what differs in every run. */
const textsFor = (type: string) => [
    "Contract Testing",
    `[${type}] [🔴 Down] broken`,
    `[${type}] [✅ Up] fixed`,
    `[${type}][https://localhost:<port>/] self-signed certificate contract-stub.test will expire in <days> days`,
    "Domain name example.com will expire in 5 days",
];

test("Apprise runs the program with the message, the target and the title", async () => {
    const runs: Array<Array<string>> = [];
    const takeRun = () => {
        const log = fs.readFileSync(path.join(server.dataDir, "apprise.log"), "utf8");
        runs.push(stable(log, since).split("\n"));
    };
    const sent = { ok: true, msg: "Sent Successfully." };
    expect(await sendAll("apprise", { appriseURL: "json://target.test", title: "Title; $(id)" }, takeRun)).toEqual(
        sent
    );
    expect(runs).toEqual(
        textsFor("apprise").map((text) => ["-vv", "-b", text, "-t", "Title; $(id)", "--", "json://target.test", ""])
    );
    expect(await send("apprise", { appriseURL: "json://target.test", title: "" })).toEqual(sent);
    takeRun();
    expect(runs.at(-1)).toEqual(["-vv", "-b", "Contract Testing", "--", "json://target.test", ""]);
    const replies = [await send("apprise", { appriseURL: "refused" }), await send("apprise", { appriseURL: "silent" })];
    expect(replies).toMatchInlineSnapshot(`
      [
        {
          "msg": "Apprise failed with exit code 1: ERROR: refused",
          "ok": false,
        },
        {
          "msg": "Sent Successfully.",
          "ok": true,
        },
      ]
    `);
});

/** Undoes the encoding of a header or a body. */
const decode = (text: string) =>
    Buffer.from(
        text.replaceAll(/=([\dA-F]{2})/g, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16))),
        "latin1"
    ).toString();
const decodeHeader = (text: string) =>
    decode(
        text
            .replaceAll(/\?=\s+=\?UTF-8\?Q\?/g, "")
            .replaceAll(/=\?UTF-8\?Q\?(.*?)\?=/g, (_match, words: string) => words.replaceAll("_", " "))
    );

/** Splits a message in its headers, sorted, and its body. */
function read(message: string) {
    const end = message.indexOf("\r\n\r\n");
    const head = message
        .slice(0, end)
        .replaceAll(/\r\n\s+/g, " ")
        .split("\r\n");
    const encoding = head.find((line) => line.startsWith("Content-Transfer-Encoding: "));
    const body = message.slice(end + 4);
    const decoded = encoding?.endsWith("quoted-printable")
        ? decode(body.replaceAll("=\r\n", ""))
        : encoding?.endsWith("base64")
          ? Buffer.from(body, "base64").toString()
          : body;
    return {
        headers: head
            .filter((line) => !/^(Message-ID|Date|Content-Transfer-Encoding):/.test(line))
            .map((line) => stable(decodeHeader(line), since))
            .sort(),
        body: stable(decoded, since).split(/\r?\n/),
    };
}

const envelope = (...recipients: Array<string>) => [
    "MAIL FROM:<from@mail.test>",
    ...recipients.map((recipient) => `RCPT TO:<${recipient}>`),
];

const recorded = recordings(import.meta.path);

describe("SMTP", () => {
    const commands: Array<string> = [];
    const messages: Array<string> = [];
    const replies = new Map([
        ["EHLO", "250-contract\r\n250 AUTH PLAIN"],
        ["DATA", "354 go on"],
        ["AUTH", "235 welcome"],
    ]);
    let port = 0;
    let mail: Bun.TCPSocketListener<{ buffer: string; isMessage: boolean }> | undefined;

    beforeAll(() => {
        mail = Bun.listen<{ buffer: string; isMessage: boolean }>({
            hostname: "127.0.0.1",
            port: 0,
            socket: {
                open(socket) {
                    socket.data = { buffer: "", isMessage: false };
                    socket.write("220 contract ESMTP\r\n");
                },
                data(socket, chunk) {
                    socket.data.buffer += chunk.toString();
                    const lines = socket.data.buffer.split(socket.data.isMessage ? "\r\n.\r\n" : "\r\n");
                    socket.data.buffer = lines.pop() ?? "";
                    for (const line of lines) {
                        if (socket.data.isMessage) {
                            messages.push(line);
                            socket.data.isMessage = false;
                            socket.write("250 accepted\r\n");
                        } else {
                            commands.push(line);
                            socket.data.isMessage = line === "DATA";
                            socket.write(`${replies.get(line.split(" ", 1)[0]) ?? "250 ok"}\r\n`);
                        }
                    }
                },
            },
        });
        port = mail.port;
    });

    afterAll(() => mail?.stop(true));

    const login = `AUTH PLAIN ${Buffer.from("\0user\0pass").toString("base64")}`;
    const server = () => ({ smtpHost: "127.0.0.1", smtpPort: port, smtpSecure: false, smtpIgnoreSTARTTLS: true });
    const addresses = { smtpFrom: '"Monitor" <from@mail.test>', smtpTo: "to@mail.test" };
    const full = {
        ...addresses,
        smtpUsername: "user",
        smtpPassword: "pass",
        smtpCC: "cc@mail.test",
        smtpBCC: "bcc@mail.test",
        smtpAdditionalHeaders: '{"X-Contract": "yes"}',
        customSubject: "{{ name }}: {{ status }}",
        customBody: "<b>{{ msg }}</b>",
    };

    const cases: Array<[string, Fields, Array<string>]> = [
        [
            "an HTML template",
            { ...full, htmlBody: true },
            [login, ...envelope("to@mail.test", "cc@mail.test", "bcc@mail.test")],
        ],
        [
            "a text template",
            { ...addresses, customSubject: " {{ msg }} ", customBody: "{{ hostnameOrURL }}: {{ msg }}" },
            envelope("to@mail.test"),
        ],
        ["no template", { ...addresses, customSubject: " ", customBody: "" }, envelope("to@mail.test")],
        [
            "the settings of the form",
            {
                ...addresses,
                smtpSecure: false,
                smtpIgnoreTLSError: false,
                htmlBody: false,
                smtpUsername: "",
                smtpPassword: "",
                smtpCC: "",
                smtpBCC: "",
                customSubject: "",
                customBody: "",
                telegramServerUrl: "https://api.telegram.org",
            },
            envelope("to@mail.test"),
        ],
        [
            "only a recipient in copy",
            { smtpFrom: "from@mail.test", smtpBCC: "bcc@mail.test" },
            envelope("bcc@mail.test"),
        ],
        [
            "addresses that are objects and lists",
            {
                smtpFrom: { name: "Monitor", address: "from@mail.test" },
                smtpTo: [{ name: "Ops", address: "ops@mail.test" }, "to@mail.test"],
                smtpCC: { name: "Team", address: "cc@mail.test" },
            },
            envelope("ops@mail.test", "to@mail.test", "cc@mail.test"),
        ],
    ];

    for (const [name, config, expected] of cases) {
        recorded.testMessages("SMTP", `sends one mail for each message with ${name}`, async () => {
            commands.length = 0;
            messages.length = 0;
            const envelopes: Array<Array<string>> = [];
            const takeEnvelope = () => {
                envelopes.push(commands.splice(0).filter((line) => /^(AUTH|MAIL|RCPT)/.test(line)));
            };
            await sendAll("smtp", { ...server(), ...config }, takeEnvelope);
            expect(envelopes).toEqual(Array.from({ length: 5 }, () => expected));
            const [test, down, up, certificate, domain] = messages.map(read);
            expect(messages).toHaveLength(5);
            return { test, down, up, certificate, domain };
        });
    }

    test("accepts the port as text", async () => {
        const config = { ...server(), ...addresses, smtpPort: String(port) };
        expect(await send("smtp", config)).toEqual({ ok: true, msg: "Sent Successfully." });
    });

    test("does not log in with only a user name or only a password", async () => {
        const config = { ...server(), ...addresses };
        commands.length = 0;
        const results = {
            "only a user name": await send("smtp", { ...config, smtpUsername: "user" }),
            "only a password": await send("smtp", { ...config, smtpPassword: "pass" }),
            logins: commands.filter((line) => line.startsWith("AUTH")),
        };
        expect(results).toMatchInlineSnapshot(`
          {
            "logins": [],
            "only a password": {
              "msg": "The login to the mail server needs both a user name and a password",
              "ok": false,
            },
            "only a user name": {
              "msg": "The login to the mail server needs both a user name and a password",
              "ok": false,
            },
          }
        `);
    });

    test("needs no complete login for a server that does not ask for one", async () => {
        const config = { ...server(), ...addresses, smtpUsername: "user" };
        const offer = replies.get("EHLO") ?? "";
        replies.set("EHLO", "250 contract");
        const reply = await send("smtp", config);
        replies.set("EHLO", offer);
        expect(reply).toEqual({ ok: true, msg: "Sent Successfully." });
    });

    test("shows the answer to a refused login without the password", async () => {
        const config = { ...server(), ...addresses, smtpUsername: "user", smtpPassword: "synthetic-secret" };
        replies.set("AUTH", "535 synthetic-secret is wrong");
        const { ok, msg } = record(await send("smtp", config));
        replies.set("AUTH", "235 welcome");
        expect({ ok, msg }).toMatchInlineSnapshot(`
          {
            "msg": "The delivery failed (code=EAUTH) (SMTP 535)",
            "ok": false,
          }
        `);
        expect(string(msg)).not.toContain("synthetic-secret");
        expect(string(msg)).not.toContain(Buffer.from("\0user\0synthetic-secret").toString("base64"));
    });

    test("signs a mail only with a domain", async () => {
        const { privateKey } = generateKeyPairSync("rsa", {
            modulusLength: 2048,
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        const key = { smtpDkimKeySelector: "selector", smtpDkimPrivateKey: privateKey };
        messages.length = 0;
        const options = {
            smtpDkimDomain: "mail.test",
            smtpDkimHashAlgo: "sha1",
            smtpDkimheaderFieldNames: "from:to:subject",
            smtpDkimskipFields: "to",
        };
        for (const dkim of [{ smtpDkimDomain: "mail.test" }, { smtpDkimDomain: "" }, options]) {
            const config = { ...server(), ...addresses, ...key, ...dkim };
            expect(await send("smtp", config)).toMatchObject({ ok: true });
        }
        const signatures = messages.map(
            (message) => message.replaceAll(/\r\n\s+/g, " ").match(/^DKIM-Signature: .*/m)?.[0]
        );
        expect(signatures).toEqual([
            expect.stringMatching(/ a=rsa-sha256;.* d=mail\.test;.* s=selector;.* h=.*to/i),
            undefined,
            expect.stringMatching(/ a=rsa-sha1;.* h=from:subject;/),
        ]);
    });

    test("does not start TLS if it has to ignore it", async () => {
        const config = { ...server(), ...addresses };
        replies.set("EHLO", "250-contract\r\n250 STARTTLS");
        commands.length = 0;
        expect(await send("smtp", config)).toMatchObject({ ok: true });
        expect(commands).not.toContain("STARTTLS");
        // The server has no TLS, so that the connection fails.
        replies.set("STARTTLS", "454 not now");
        expect(await send("smtp", { ...config, smtpIgnoreSTARTTLS: false })).toMatchObject({ ok: false });
        expect(commands).toContain("STARTTLS");
        replies.set("EHLO", "250-contract\r\n250 AUTH PLAIN");
    });

    test("accepts a certificate that is not trusted only if it has to", async () => {
        const secureMail = Bun.listen({
            hostname: "127.0.0.1",
            port: 0,
            tls: stubCertificate,
            socket: {
                open: (socket) => void socket.write("220 contract ESMTP\r\n"),
                data(socket, chunk) {
                    const line = chunk.toString();
                    socket.write(line.startsWith("DATA") ? "354 go on\r\n" : "250 ok\r\n");
                },
            },
        });
        const config = { smtpHost: "127.0.0.1", smtpPort: secureMail.port, smtpSecure: true, ...addresses };
        const answers = {
            strict: await send("smtp", config),
            // The connection starts with TLS, so that there is no STARTTLS to ignore.
            "strict without STARTTLS": await send("smtp", { ...config, smtpIgnoreSTARTTLS: true }),
            ignored: await send("smtp", { ...config, smtpIgnoreTLSError: true }),
        };
        secureMail.stop(true);
        expect(answers).toMatchInlineSnapshot(`
          {
            "ignored": {
              "msg": "Sent Successfully.",
              "ok": true,
            },
            "strict": {
              "msg": "self signed certificate (code=ESOCKET)",
              "ok": false,
            },
            "strict without STARTTLS": {
              "msg": "self signed certificate (code=ESOCKET)",
              "ok": false,
            },
          }
        `);
    });

    test("refuses additional headers that are not JSON", async () => {
        const config = { ...server(), ...addresses, smtpAdditionalHeaders: "X-Contract: yes" };
        expect(await send("smtp", config)).toEqual({ ok: false, msg: "Additional Headers is not a valid JSON" });
    });
});

test("Nostr publishes an encrypted direct message for each recipient", async () => {
    const received: Array<Event> = [];
    let isAccepting = true;
    const relay = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, bun) => (bun.upgrade(request) ? undefined : new Response("", { status: 400 })),
        websocket: {
            message(socket, text) {
                const [kind, event]: [string, Event] = JSON.parse(String(text));
                if (kind === "EVENT") {
                    received.push(event);
                    socket.send(JSON.stringify(["OK", event.id, isAccepting, isAccepting ? "" : "blocked: no"]));
                }
            },
        },
    });
    const sender = generateSecretKey();
    const recipients = [generateSecretKey(), generateSecretKey()];
    const config = {
        sender: nip19.nsecEncode(sender),
        recipients: recipients.map((key) => nip19.npubEncode(getPublicKey(key))).join("\n"),
        relays: `ws://127.0.0.1:${relay.port}`,
    };
    expect(await send("nostr", config)).toEqual({ ok: true, msg: "1/1 relays connected." });
    received.length = 0;
    await sendAll("nostr", config);
    const delivered = received.splice(0);
    isAccepting = false;
    const replies = {
        refused: await send("nostr", config),
        "a private key as the recipient": await send("nostr", { ...config, recipients: config.sender }),
        "no key as the sender": await send("nostr", { ...config, sender: "sender" }),
        "another key as the sender": await send("nostr", { ...config, sender: config.recipients.split("\n")[0] }),
    };
    await relay.stop(true);
    expect(replies).toMatchInlineSnapshot(`
      {
        "a private key as the recipient": {
          "msg": "Recipient 1 is not an npub",
          "ok": false,
        },
        "another key as the sender": {
          "msg": "The sender key must be a private key (nsec)",
          "ok": false,
        },
        "no key as the sender": {
          "msg": "Failed to decode the private key of the sender",
          "ok": false,
        },
        "refused": {
          "msg": "A relay did not take the message",
          "ok": false,
        },
      }
    `);
    const texts = textsFor("nostr");
    expect(delivered).toHaveLength(2 * texts.length);
    for (const [index, event] of delivered.entries()) {
        const recipient = recipients[index % 2];
        expect(verifyEvent(event)).toBe(true);
        expect([event.kind, event.tags]).toEqual([1059, [["p", getPublicKey(recipient)]]]);
        const message = nip59.unwrapEvent(event, recipient);
        expect({ ...message, content: stable(message.content, since) }).toMatchObject({
            kind: 14,
            pubkey: getPublicKey(sender),
            content: texts[Math.floor(index / 2)],
            tags: [["p", getPublicKey(recipient)]],
        });
    }
});

test("Nostr logs in to a relay that asks for it", async () => {
    const received: Array<string> = [];
    const logins: Array<Event> = [];
    const relay = Bun.serve<{ isLoggedIn: boolean }>({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, bun) =>
            bun.upgrade(request, { data: { isLoggedIn: false } }) ? undefined : new Response("", { status: 400 }),
        websocket: {
            open: (socket) => void socket.send(JSON.stringify(["AUTH", "challenge"])),
            message(socket, text) {
                const [kind, event]: [string, Event] = JSON.parse(String(text));
                if (kind === "AUTH") {
                    logins.push(event);
                    socket.data.isLoggedIn = true;
                } else if (socket.data.isLoggedIn) {
                    received.push(event.id);
                }
                const { isLoggedIn } = socket.data;
                socket.send(JSON.stringify(["OK", event.id, isLoggedIn, isLoggedIn ? "" : "auth-required: log in"]));
            },
        },
    });
    const sender = generateSecretKey();
    const reply = await send("nostr", {
        sender: nip19.nsecEncode(sender),
        recipients: [generateSecretKey(), generateSecretKey()]
            .map((key) => nip19.npubEncode(getPublicKey(key)))
            .join("\n"),
        relays: `ws://127.0.0.1:${relay.port}`,
    });
    await relay.stop(true);
    expect(reply).toEqual({ ok: true, msg: "1/1 relays connected." });
    expect(new Set(received).size).toBe(2);
    expect(logins).toHaveLength(1);
    const [login] = logins;
    expect(verifyEvent(login)).toBe(true);
    expect([login.kind, login.pubkey]).toEqual([22_242, getPublicKey(sender)]);
    expect(login.tags).toContainEqual(["challenge", "challenge"]);
});

test("Teltonika accepts a certificate that is not trusted only if it has to", async () => {
    // The other servers under test accept every certificate.
    const strict = await ContractServer.startWithAdmin({ env: { NODE_TLS_REJECT_UNAUTHORIZED: "1" } });
    await strict.server.during(async () => {
        const { config, answer } = httpProviders.get("Teltonika") ?? {};
        strict.server.outbound.respond = answer ?? defaultAnswer;
        const sendWith = (teltonikaUnsafeTls: boolean) =>
            strict.client.request("testNotification", notificationOf("Teltonika", { ...config, teltonikaUnsafeTls }));
        const refused = await sendWith(false);
        const ignored = await sendWith(true);
        expect(strict.server.outbound.requests).toHaveLength(2);
        expect(ignored).toEqual({ ok: true, msg: "Sent Successfully." });
        // The Bun version in the compiled binary gives the error no cause.
        const message = "self signed certificate (code=DEPTH_ZERO_SELF_SIGNED_CERT)";
        expect(refused).toMatchObject({ ok: false });
        expect([message, `${message} - cause: self signed certificate`]).toContain(string(record(refused).msg));
    });
});

test("Web push sends an encrypted message that is signed with the key of the server", async () => {
    const requests: Array<{ headers: Record<string, string>; body: Buffer }> = [];
    const service = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: stubCertificate,
        async fetch(request) {
            requests.push({
                headers: Object.fromEntries(request.headers),
                body: Buffer.from(await request.arrayBuffer()),
            });
            return new Response("", { status: 201 });
        },
    });
    const { msg: serverKey } = record(await client.request("getWebpushVapidPublicKey"));
    const browser = createECDH("prime256v1");
    const browserKey = browser.generateKeys();
    const auth = randomBytes(16);
    const origin = `https://localhost:${service.port}`;
    const subscription = {
        endpoint: `${origin}/push`,
        keys: { p256dh: browserKey.toString("base64url"), auth: auth.toString("base64url") },
    };
    const open = (body: Buffer) => {
        // RFC 8291: the body is salt, record size, the length of the sender's key, that key, and the encrypted text.
        const salt = body.subarray(0, 16);
        const senderKey = body.subarray(21, 21 + body[20]);
        const encrypted = body.subarray(21 + body[20]);
        const context = Buffer.concat([Buffer.from("WebPush: info\0"), browserKey, senderKey]);
        const secret = Buffer.from(hkdfSync("sha256", browser.computeSecret(senderKey), auth, context, 32));
        const derive = (name: string, length: number) =>
            Buffer.from(hkdfSync("sha256", secret, salt, Buffer.from(`Content-Encoding: ${name}\0`), length));
        const decipher = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
        decipher.setAuthTag(encrypted.subarray(-16));
        const text = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
        const json: Json = JSON.parse(text.subarray(0, text.lastIndexOf(2)).toString());
        return json;
    };
    await sendAll("Webpush", { subscription });
    expect(await send("Webpush", { subscription })).toEqual({ ok: true, msg: "Sent Successfully." });
    requests.pop();
    await service.stop(true);
    const texts = requests.map((request) => open(request.body));
    expect(requests).toHaveLength(5);
    for (const { headers } of requests) {
        expect(headers).toMatchObject({ "content-encoding": "aes128gcm", "content-type": "application/octet-stream" });
        const [, token, key] = headers.authorization.match(/^vapid t=(\S+), k=(\S+)$/) ?? [];
        expect(key).toBe(string(serverKey));
        const [header, payload, signature] = token.split(".");
        const point = Buffer.from(key, "base64url");
        const publicKey = createPublicKey({
            format: "jwk",
            key: {
                kty: "EC",
                crv: "P-256",
                x: point.subarray(1, 33).toString("base64url"),
                y: point.subarray(33).toString("base64url"),
            },
        });
        const signed = Buffer.from(`${header}.${payload}`);
        const verifyKey = { key: publicKey, dsaEncoding: "ieee-p1363" } as const;
        expect(verify("sha256", signed, verifyKey, Buffer.from(signature, "base64url"))).toBe(true);
        const { exp, ...claims } = record(JSON.parse(Buffer.from(payload, "base64url").toString()));
        expect(claims).toEqual({ aud: origin, sub: "https://github.com/iglo-tech/iglo.monitor" });
        const halfDay = 12 * 3600;
        expect(exp).toBeWithin(Math.floor(since / 1000) + halfDay, Math.floor(Date.now() / 1000) + halfDay + 1);
    }
    expect(texts.map((text) => stable(JSON.stringify(text), since))).toEqual(
        textsFor("Webpush").map((body) => JSON.stringify({ title: "iglo.monitor", body }))
    );
});

recorded.testNames();
