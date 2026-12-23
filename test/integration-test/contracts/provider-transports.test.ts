import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19, nip59, verifyEvent } from "nostr-tools";
import type { Event } from "nostr-tools";
import { ContractServer, record, string, within } from "./harness";
import type { Client, Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({
        programs: { apprise: 'printf "%s\n" "$@" > "$HOME/apprise.log"; echo Sent' },
    }));
});

afterAll(() => server?.dispose());

const send = (type: string, config: Fields) =>
    client.request("testNotification", { name: "Contract", type, ...config });

test("Apprise runs the program with the message, the target and the title", async () => {
    expect(await send("apprise", { appriseURL: "json://target.test", title: "Title; $(id)" })).toEqual({
        ok: true,
        msg: "Sent Successfully.",
    });
    expect(fs.readFileSync(path.join(server.dataDir, "apprise.log"), "utf8").split("\n")).toEqual([
        "-vv",
        "-b",
        "Contract Testing",
        "json://target.test",
        "-t",
        "Title; $(id)",
        "",
    ]);
});

test("SMTP logs in and sends one message to every recipient", async () => {
    const commands: Array<string> = [];
    let message = "";
    const mail = Bun.listen<{ buffer: string; isMessage: boolean }>({
        hostname: "127.0.0.1",
        port: 0,
        socket: {
            open(socket) {
                socket.data = { buffer: "", isMessage: false };
                socket.write("220 contract ESMTP\r\n");
            },
            data(socket, chunk) {
                socket.data.buffer += chunk.toString();
                const end = socket.data.isMessage ? "\r\n.\r\n" : "\r\n";
                const lines = socket.data.buffer.split(end);
                socket.data.buffer = lines.pop() ?? "";
                for (const line of lines) {
                    if (socket.data.isMessage) {
                        message = line;
                        socket.data.isMessage = false;
                        socket.write("250 accepted\r\n");
                    } else {
                        commands.push(line);
                        socket.data.isMessage = line === "DATA";
                        socket.write(
                            line.startsWith("EHLO")
                                ? "250-contract\r\n250 AUTH PLAIN\r\n"
                                : line === "DATA"
                                  ? "354 go on\r\n"
                                  : line.startsWith("AUTH")
                                    ? "235 welcome\r\n"
                                    : "250 ok\r\n"
                        );
                    }
                }
            },
        },
    });
    expect(
        await send("smtp", {
            smtpHost: "127.0.0.1",
            smtpPort: mail.port,
            smtpSecure: false,
            smtpIgnoreSTARTTLS: true,
            smtpUsername: "user",
            smtpPassword: "pass",
            smtpFrom: '"Monitor" <from@mail.test>',
            smtpTo: "to@mail.test",
            smtpCC: "cc@mail.test",
            smtpBCC: "bcc@mail.test",
            smtpAdditionalHeaders: '{"X-Contract": "yes"}',
            customSubject: "{{ name }}: {{ status }}",
            customBody: "<b>{{ msg }}</b>",
            htmlBody: true,
        })
    ).toEqual({ ok: true, msg: "Sent Successfully." });
    mail.stop(true);
    expect(commands.filter((line) => /^(AUTH|MAIL|RCPT)/.test(line))).toEqual([
        `AUTH PLAIN ${Buffer.from("\0user\0pass").toString("base64")}`,
        "MAIL FROM:<from@mail.test>",
        "RCPT TO:<to@mail.test>",
        "RCPT TO:<cc@mail.test>",
        "RCPT TO:<bcc@mail.test>",
    ]);
    const [head, body] = message.split("\r\n\r\n");
    expect(
        head
            .split("\r\n")
            .filter((line) => !/^(Message-ID|Date|Content-Transfer-Encoding):/.test(line))
            .sort()
    ).toMatchInlineSnapshot(`
          [
            " =?UTF-8?Q?=EF=B8=8F_Test?=",
            "Cc: cc@mail.test",
            "Content-Type: text/html; charset=utf-8",
            "From: Monitor <from@mail.test>",
            "MIME-Version: 1.0",
            "Subject: =?UTF-8?Q?Monitor_Name_not_available=3A_=E2=9A=A0?=",
            "To: to@mail.test",
            "X-Contract: yes",
          ]
        `);
    expect(body).toBe("<b>Contract Testing</b>");
});

test("Nostr publishes an encrypted direct message for each recipient", async () => {
    const received: Array<Event> = [];
    const relay = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request, bun) => (bun.upgrade(request) ? undefined : new Response("", { status: 400 })),
        websocket: {
            message(socket, text) {
                const [kind, event]: [string, Event] = JSON.parse(String(text));
                if (kind === "EVENT") {
                    received.push(event);
                    socket.send(JSON.stringify(["OK", event.id, true, ""]));
                }
            },
        },
    });
    const sender = generateSecretKey();
    const recipients = [generateSecretKey(), generateSecretKey()];
    expect(
        await send("nostr", {
            sender: nip19.nsecEncode(sender),
            recipients: recipients.map((key) => nip19.npubEncode(getPublicKey(key))).join("\n"),
            relays: `ws://127.0.0.1:${relay.port}`,
        })
    ).toEqual({ ok: true, msg: "1/1 relays connected." });
    await relay.stop(true);
    expect(received).toHaveLength(2);
    for (const [index, event] of received.entries()) {
        const recipient = recipients[index];
        expect(verifyEvent(event)).toBe(true);
        expect([event.kind, event.tags]).toEqual([1059, [["p", getPublicKey(recipient)]]]);
        expect(nip59.unwrapEvent(event, recipient)).toMatchObject({
            kind: 14,
            pubkey: getPublicKey(sender),
            content: "Contract Testing",
            tags: [["p", getPublicKey(recipient)]],
        });
    }
});

test("Web push sends an encrypted message that is signed with the key of the server", async () => {
    const { promise, resolve } = Promise.withResolvers<{ headers: Record<string, string>; body: Buffer }>();
    const service = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: stubCertificate,
        async fetch(request) {
            resolve({ headers: Object.fromEntries(request.headers), body: Buffer.from(await request.arrayBuffer()) });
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
    expect(await send("Webpush", { subscription })).toEqual({ ok: true, msg: "Sent Successfully." });
    const { headers, body } = await within(promise, "no web push request");
    await service.stop(true);

    expect(headers).toMatchObject({ "content-encoding": "aes128gcm", "content-type": "application/octet-stream" });
    const [, token, key] = headers.authorization.match(/^vapid t=(\S+), k=(\S+)$/) ?? [];
    expect(key).toBe(string(serverKey));
    const claims = record(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()));
    expect(claims).toEqual({ aud: origin, exp: expect.any(Number), sub: "https://github.com/iglo-tech/iglo.monitor" });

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
    expect(JSON.parse(text.subarray(0, text.lastIndexOf(2)).toString())).toEqual({
        title: "iglo.monitor",
        body: "Contract Testing",
    });
});
