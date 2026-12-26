import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createServer } from "node:tls";
import { ContractServer, record } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";
import { checkOnce, DOWN, PATIENT, refusedPort, StandIn, UP, within } from "./monitor-checks";
import { stubCertificate } from "./outbound-stub";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

const check = (port: number, values: Fields = {}) =>
    checkOnce(client, { type: "port", hostname: "127.0.0.1", port, timeout: PATIENT, ...values });

/** Speaks SMTP up to the answer to STARTTLS. */
const mailServer = (answer: string, capability = "250-STARTTLS\r\n250 HELP", isSplit = false) =>
    new StandIn({
        open: (socket) => void socket.write("220 mail.test ESMTP\r\n"),
        data: (socket, data) => {
            const command = data.toString();
            if (command.startsWith("EHLO")) {
                if (isSplit) {
                    socket.write("250-mail.test ESMTP\r\n");
                    setTimeout(() => socket.write(`${capability}\r\n`), 50);
                } else {
                    socket.write(`250-mail.test\r\n${capability}\r\n`);
                }
            } else if (command.startsWith("STARTTLS")) {
                socket.write(answer);
            }
        },
    });

test("a port that accepts a connection is up, and the connection is closed", async () => {
    using target = new StandIn();
    expect(await check(target.port)).toEqual({ status: UP, msg: expect.stringMatching(/^\d+ ms$/) });
    expect(target.accepted).toBe(1);
    expect(await target.allClosed()).toBe(true);
});

test("a refused connection is down", async () => {
    expect(await check(refusedPort())).toEqual({ status: DOWN, msg: "Connection failed" });
});

const byName = { hostname: "localhost", expiryNotification: true };

test("TLS: an answer that is not TLS, and no answer", async () => {
    using wrong = new StandIn({ data: (socket) => void socket.write("this is not TLS\r\n") });
    using silent = new StandIn();
    const values = { ...byName, smtpSecurity: "secure" };
    const answered = await check(wrong.port, values);
    expect(answered).toEqual({ status: DOWN, msg: expect.stringMatching(/^TLS Connection failed: /) });
    expect(await check(silent.port, { ...values, timeout: 2 })).toEqual({
        status: DOWN,
        msg: "TLS Connection failed: Connection timed out",
    });
    expect(await wrong.allClosed()).toBe(true);
    expect(await silent.allClosed()).toBe(true);
});

test("TLS: a certificate that is not trusted", async () => {
    using target = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response() });
    const result = await check(target.port ?? 0, { ...byName, smtpSecurity: "secure" });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toMatchSnapshot();
});

test("TLS: a host that is an IP address", async () => {
    using target = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response() });
    // The certificate is read and found untrusted, as with a name.
    const result = await check(target.port ?? 0, { smtpSecurity: "secure", expiryNotification: true });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toMatchSnapshot();
});

test("STARTTLS: a server that refuses it, and one that never answers", async () => {
    using refusing = mailServer("454 TLS not available\r\n");
    using silent = new StandIn();
    const values = { ...byName, smtpSecurity: "starttls" };
    for (const target of [refusing, silent]) {
        const result = await check(target.port, { ...values, ...(target === silent && { timeout: 2 }) });
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot();
        expect(await target.allClosed()).toBe(true);
    }
});

test("STARTTLS: an offer in the last line of the answer to EHLO", async () => {
    using target = mailServer("454 TLS not available\r\n", "250 STARTTLS");
    const result = await check(target.port, { ...byName, smtpSecurity: "starttls" });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toMatchSnapshot();
});

test("STARTTLS: an answer to EHLO that arrives line by line", async () => {
    using target = mailServer("454 TLS not available\r\n", "250 STARTTLS", true);
    const result = await check(target.port, { ...byName, smtpSecurity: "starttls" });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toBe("Unexpected response: 454 TLS not available\r\n");
});

test("STARTTLS: a port that answers EHLO with something that is not SMTP, without end", async () => {
    for (const piece of ["x".repeat(600), "not SMTP\n"]) {
        using target = new StandIn({
            open: (socket) => void socket.write("220 mail.test ESMTP\r\n"),
            data: (socket) => {
                const timer = setInterval(() => socket.write(piece) < 0 && clearInterval(timer), 10);
            },
        });
        const result = await within(8, () => check(target.port, { ...byName, smtpSecurity: "starttls" }));
        expect(result.status).toBe(DOWN);
        expect(result.msg).toStartWith(`Unexpected response: ${piece.slice(0, 8)}`);
        expect(result.msg.length).toBeLessThan(1100);
        expect(await target.allClosed()).toBe(true);
    }
});

test("an expected TLS alert: a server that answers without TLS, and one that says nothing", async () => {
    using wrong = new StandIn({ data: (socket) => void socket.write("this is not TLS\r\n") });
    using silent = new StandIn();
    const values = { hostname: "localhost", expectedTlsAlert: "certificate_required" };
    for (const target of [wrong, silent]) {
        const result = await check(target.port, { ...values, ...(target === silent && { timeout: 2 }) });
        expect(result.status).toBe(DOWN);
        expect(result.msg).toMatchSnapshot();
        expect(await target.allClosed()).toBe(true);
    }
});

test("an expected TLS alert: a host that is an IP address", async () => {
    using target = new StandIn();
    const result = await check(target.port, { expectedTlsAlert: "certificate_required", timeout: 2 });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toMatchSnapshot();
});

/** A fatal alert, as the whole answer to the handshake of the client. */
const alert = (code: number) => new Uint8Array([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, code]);

test.each([
    ["handshake_failure", 40],
    ["bad_certificate", 42],
    ["certificate_revoked", 44],
    ["certificate_expired", 45],
    ["certificate_unknown", 46],
    ["unknown_ca", 48],
    ["access_denied", 49],
    ["certificate_required", 116],
] as const)("an expected TLS alert: %s", async (name, code) => {
    using target = new StandIn({ data: (socket) => void socket.end(alert(code)) });
    expect(await check(target.port, { expectedTlsAlert: name })).toEqual({
        status: UP,
        msg: `TLS alert received as expected: ${name} (${code})`,
    });
    expect(await target.allClosed()).toBe(true);
});

// With TLS 1.3 the server refuses the client only after the handshake.
test.each([
    ["TLSv1.2", "handshake_failure", 40],
    ["TLSv1.3", "certificate_required", 116],
] as const)("a server that requires a client certificate, with %s", async (version, name, code) => {
    const target = createServer({
        ...stubCertificate,
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: version,
        maxVersion: version,
    });
    target.on("tlsClientError", () => {});
    await once(target.listen(0, "127.0.0.1"), "listening");
    try {
        const address = target.address();
        const port = typeof address === "object" && address ? address.port : 0;
        expect(await check(port, { expectedTlsAlert: name, ignoreTls: true })).toEqual({
            status: UP,
            msg: `TLS alert received as expected: ${name} (${code})`,
        });
    } finally {
        target.close();
    }
});

test("an expected TLS alert that comes after the time limit of the handshake, within its own second", async () => {
    const target = createServer({ ...stubCertificate, requestCert: true, rejectUnauthorized: true });
    target.on("tlsClientError", () => {});
    await once(target.listen(0, "127.0.0.1"), "listening");
    const address = target.address();
    const port = typeof address === "object" && address ? address.port : 0;
    // The handshake ends just before the limit of 2 seconds, and the alert comes just after it.
    const slow = net.createServer((client) => {
        const upstream = net.connect(port, "127.0.0.1");
        let delay = 1700;
        let previous = 0;
        upstream.on("data", (data) => {
            previous = Math.max(previous, Date.now() + delay);
            setTimeout(() => client.write(data), previous - Date.now());
            delay = 600;
        });
        client.on("data", (data) => upstream.write(data));
        client.on("close", () => upstream.destroy());
        client.on("error", () => upstream.destroy());
        upstream.on("error", () => client.destroy());
    });
    await once(slow.listen(0, "127.0.0.1"), "listening");
    try {
        const front = slow.address();
        const values = { expectedTlsAlert: "certificate_required", ignoreTls: true, timeout: 2 };
        expect(await check(typeof front === "object" && front ? front.port : 0, values)).toEqual({
            status: UP,
            msg: "TLS alert received as expected: certificate_required (116)",
        });
    } finally {
        slow.close();
        target.close();
    }
});

test("a certificate notice that takes longer than the time limit does not turn a healthy port down", async () => {
    const fixtures = path.join(import.meta.dirname, "fixtures");
    const trusted = path.join(fixtures, "address.crt");
    const tls = {
        cert: fs.readFileSync(trusted, "utf8"),
        key: fs.readFileSync(path.join(fixtures, "address.key"), "utf8"),
    };
    using target = Bun.serve({ hostname: "127.0.0.1", port: 0, tls, fetch: () => new Response("ok") });
    const env = { NODE_TLS_REJECT_UNAUTHORIZED: "1", NODE_EXTRA_CA_CERTS: trusted };
    const strict = await ContractServer.startWithAdmin({ env });
    await strict.server.during(async () => {
        let notices = 0;
        strict.server.outbound.respond = async () => {
            notices++;
            await Bun.sleep(4000);
            return new Response("ok");
        };
        const limits = { tlsExpiryNotifyDays: [1_000_000] };
        expect(await strict.client.request("setSettings", limits, "")).toMatchObject({ ok: true });
        const hook = { name: "Hook", type: "webhook", webhookURL: "http://hook.test/", webhookContentType: "json" };
        expect(await strict.client.request("addNotification", hook, null)).toMatchObject({ ok: true, id: 1 });

        const mark = strict.client.mark();
        const payload = monitorPayload({
            type: "port",
            hostname: "localhost",
            port: target.port,
            smtpSecurity: "secure",
            expiryNotification: true,
            notificationIDList: { 1: true },
            timeout: 2,
            interval: 3600,
        });
        const id = record(await strict.client.request("add", payload)).monitorID;
        const isOwn = ([beat]: Array<unknown>) => record(beat).monitorID === id;
        const [beat] = await strict.client.next(mark, "heartbeat", isOwn);
        expect(record(beat).status).toBe(UP);
        expect(notices).toBe(1);
    });
});
