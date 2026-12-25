import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import type { Client, Fields } from "./harness";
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
