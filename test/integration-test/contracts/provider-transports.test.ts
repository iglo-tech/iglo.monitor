import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { generateSecretKey, getPublicKey, nip19, nip59, verifyEvent } from "nostr-tools";
import type { Event } from "nostr-tools";
import { ContractServer, number, record, string } from "./harness";
import type { Client, Fields, Json } from "./harness";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";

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

/** Makes a monitor with this notification go down, and returns after its alert was sent. */
async function alertDown(type: string, config: Fields) {
    const notification = record(await client.request("addNotification", { name: "Contract", type, ...config }, null));
    const id = number(notification.id);
    const monitor = { type: "push", name: type, pushToken: type, interval: 3600, notificationIDList: { [id]: true } };
    expect(await client.request("add", monitorPayload(monitor))).toMatchObject({ ok: true });
    for (const query of ["status=up", "status=down&msg=broken"]) {
        const response = await fetch(`${server.url}/api/push/${type}?${query}`);
        expect(await response.json()).toEqual({ ok: true });
    }
    expect(
        server.row("SELECT last_notification_at AS time FROM monitor_notification WHERE notification_id = ?", id)
    ).toEqual({ time: expect.any(String) });
}

const appriseRun = (message: string) => ["-vv", "-b", message, "json://target.test", "-t", "Title; $(id)", ""];
const lastAppriseRun = () => fs.readFileSync(path.join(server.dataDir, "apprise.log"), "utf8").split("\n");

test("Apprise runs the program with the message, the target and the title", async () => {
    const config = { appriseURL: "json://target.test", title: "Title; $(id)" };
    expect(await send("apprise", config)).toEqual({ ok: true, msg: "Sent Successfully." });
    expect(lastAppriseRun()).toEqual(appriseRun("Contract Testing"));
    await alertDown("apprise", config);
    expect(lastAppriseRun()).toEqual(appriseRun("[apprise] [🔴 Down] broken"));
});

test("SMTP logs in and sends one message to every recipient", async () => {
    const commands: Array<string> = [];
    const messages: Array<string> = [];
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
                        messages.push(line);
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
    const config = {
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
    };
    const envelope = [
        `AUTH PLAIN ${Buffer.from("\0user\0pass").toString("base64")}`,
        "MAIL FROM:<from@mail.test>",
        "RCPT TO:<to@mail.test>",
        "RCPT TO:<cc@mail.test>",
        "RCPT TO:<bcc@mail.test>",
    ];
    const takeEnvelope = () => commands.splice(0).filter((line) => /^(AUTH|MAIL|RCPT)/.test(line));
    expect(await send("smtp", config)).toEqual({ ok: true, msg: "Sent Successfully." });
    expect(takeEnvelope()).toEqual(envelope);
    await alertDown("smtp", config);
    expect(takeEnvelope()).toEqual(envelope);
    mail.stop(true);
    expect(messages).toHaveLength(2);

    const [alertHead, alertBody] = messages[1].split("\r\n\r\n");
    expect(alertHead).toContain("Subject: =?UTF-8?Q?smtp=3A_=F0=9F=94=B4_Down?=");
    expect(alertBody).toBe("<b>[smtp] [=F0=9F=94=B4 Down] broken</b>");
    const [head, body] = messages[0].split("\r\n\r\n");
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
    const config = {
        sender: nip19.nsecEncode(sender),
        recipients: recipients.map((key) => nip19.npubEncode(getPublicKey(key))).join("\n"),
        relays: `ws://127.0.0.1:${relay.port}`,
    };
    expect(await send("nostr", config)).toEqual({ ok: true, msg: "1/1 relays connected." });
    await alertDown("nostr", config);
    await relay.stop(true);
    expect(received).toHaveLength(4);
    for (const [index, event] of received.entries()) {
        const recipient = recipients[index % 2];
        expect(verifyEvent(event)).toBe(true);
        expect([event.kind, event.tags]).toEqual([1059, [["p", getPublicKey(recipient)]]]);
        expect(nip59.unwrapEvent(event, recipient)).toMatchObject({
            kind: 14,
            pubkey: getPublicKey(sender),
            content: index < 2 ? "Contract Testing" : "[nostr] [🔴 Down] broken",
            tags: [["p", getPublicKey(recipient)]],
        });
    }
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
    expect(await send("Webpush", { subscription })).toEqual({ ok: true, msg: "Sent Successfully." });
    await alertDown("Webpush", { subscription });
    await service.stop(true);
    expect(requests).toHaveLength(2);
    const texts = requests.map((request) => open(request.body));
    const [{ headers }] = requests;

    expect(headers).toMatchObject({ "content-encoding": "aes128gcm", "content-type": "application/octet-stream" });
    const [, token, key] = headers.authorization.match(/^vapid t=(\S+), k=(\S+)$/) ?? [];
    expect(key).toBe(string(serverKey));
    const claims = record(JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()));
    expect(claims).toEqual({ aud: origin, exp: expect.any(Number), sub: "https://github.com/iglo-tech/iglo.monitor" });
    expect(texts).toEqual([
        { title: "iglo.monitor", body: "Contract Testing" },
        { title: "iglo.monitor", body: "[Webpush] [🔴 Down] broken" },
    ]);
});
