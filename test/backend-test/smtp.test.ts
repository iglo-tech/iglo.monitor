import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import dns from "node:dns";
import { once } from "node:events";
import net from "node:net";
import tls from "node:tls";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { UP } from "@/constants";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { smtpCheck } from "@/server/monitor-types/smtp";
import { sendNotification } from "@/server/notification-provider-registry";
import { asClass } from "@/../test/prepared-checks";
import { sendDirectly, testRegistry } from "@/../test/notification-registry";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";

type Behaviour = {
    /** Speaks TLS from the first byte. */
    secure?: boolean;
    startTls?: boolean;
    auth?: string;
    replies?: Record<string, string>;
    /** How long the greeting takes, in milliseconds. */
    greetingDelay?: number;
};

type Settings = Record<string, string | number | boolean>;

const cleanups: Array<() => void> = [];

afterEach(() => {
    for (const cleanup of cleanups.splice(0)) {
        cleanup();
    }
});

/** A fake mail server that records the commands, marked with TLS if they came encrypted, and the messages. */
async function startServer({
    secure = false,
    startTls = false,
    auth,
    replies = {},
    greetingDelay = 0,
}: Behaviour = {}) {
    const commands: Array<string> = [];
    const messages: Array<string> = [];
    const serve = (socket: net.Socket, encrypted: boolean) => {
        let pending = "";
        let isMessage = false;
        const answer = (line: string) => {
            const command = line.split(" ", 1)[0] ?? "";
            commands.push(encrypted ? `TLS ${line}` : line);
            if (command === "EHLO") {
                const features = [startTls && !encrypted && "STARTTLS", auth && `AUTH ${auth}`].filter(Boolean);
                return [...features.map((feature) => `250-${feature}\r\n`), "250 SMTPUTF8\r\n"].join("");
            }
            const standard = new Map(Object.entries({ STARTTLS: "220 go on", AUTH: "235 welcome", DATA: "354 go on" }));
            return `${replies[command] ?? standard.get(command) ?? "250 ok"}\r\n`;
        };
        const read = (chunk: Buffer) => {
            pending += chunk.toString("latin1");
            const lines = pending.split(isMessage ? "\r\n.\r\n" : "\r\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
                if (isMessage) {
                    messages.push(line);
                    isMessage = false;
                    socket.write("250 accepted\r\n");
                } else {
                    socket.write(answer(line));
                    isMessage = line === "DATA";
                    if (line === "STARTTLS") {
                        socket.off("data", read);
                        serve(new tls.TLSSocket(socket, { isServer: true, ...stubCertificate }), true);
                    }
                }
            }
        };
        socket.on("error", () => {});
        socket.on("data", read);
    };
    const greet = (socket: net.Socket) => {
        serve(socket, secure);
        setTimeout(() => socket.write("220 fake ESMTP\r\n"), greetingDelay);
    };
    const server = secure ? tls.createServer(stubCertificate, greet) : net.createServer(greet);
    await once(server.listen(0, "127.0.0.1"), "listening");
    cleanups.push(() => server.close());
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("The server has no port");
    }
    return { port: address.port, commands, messages };
}

const answerWith =
    (answer: Array<string>, delay: number) => (_host: string, done: (error: null, result: Array<string>) => void) =>
        void setTimeout(() => done(null, [...answer]), delay);

/** Makes every host name lead to these addresses, after a delay in milliseconds. */
function resolveTo(addresses: Array<string>, delay = 0) {
    for (const owner of [dns, dns.Resolver.prototype]) {
        const { resolve4, resolve6 } = owner;
        Object.assign(owner, { resolve4: answerWith(addresses, delay), resolve6: answerWith([], delay) });
        cleanups.push(() => Object.assign(owner, { resolve4, resolve6 }));
    }
}

/** The error that a promise fails with, as text. */
async function failure(result: Promise<unknown>) {
    try {
        await result;
    } catch (error) {
        return String(error);
    }
    throw new Error("It did not fail");
}

const settingsFor = (port: number) => ({
    smtpHost: "127.0.0.1",
    smtpPort: port,
    smtpSecure: false,
    smtpIgnoreSTARTTLS: true,
    smtpFrom: "Monitor <from@mail.test>",
    smtpTo: "to@mail.test",
});

const send = (port: number, options: Settings = {}, text = "Testing") =>
    sendDirectly("smtp", { ...settingsFor(port), ...options }, text);

async function verify(port: number, options: Settings = {}) {
    const heartbeat = { status: 0, msg: "" };
    await asClass(smtpCheck).check({ hostname: "127.0.0.1", port, timeout: 4, ...options }, heartbeat, {});
    return heartbeat;
}

/** The message that is stored and shown for a failed check. */
async function shownFailure(monitor: Settings) {
    const heartbeat = { status: 0, msg: "" };
    try {
        await asClass(smtpCheck).check({ timeout: 4, ...monitor }, heartbeat, {});
    } catch (error) {
        return describeConnectionError(error, secretsOfMonitor(monitor));
    }
    throw new Error("The check did not fail");
}

describe("Email notification", () => {
    test.each([
        ["a list", "a@mail.test, Ann <b@mail.test>", ["a@mail.test", "b@mail.test"]],
        ["semicolons", "a@mail.test; b@mail.test", ["a@mail.test", "b@mail.test"]],
        ["a name with a comma", '"B, Ann" <a@mail.test>', ["a@mail.test"]],
        ["the same address twice", "a@mail.test, a@mail.test", ["a@mail.test"]],
        ["a host without a dot", "root@localhost", ["root@localhost"]],
    ])("sends to %s", async (_name, smtpTo, recipients) => {
        const { port, commands } = await startServer();
        expect(await send(port, { smtpTo })).toBe("Sent Successfully.");
        expect(commands.filter((line) => line.startsWith("RCPT"))).toEqual(
            recipients.map((recipient) => `RCPT TO:<${recipient}>`)
        );
    });

    // Old versions and imports can have stored them. A message that can be delivered has to be.
    test.each([
        ["no DKIM domain", { smtpDkimDomain: false, smtpDkimKeySelector: 0, smtpDkimPrivateKey: false }, "Testing"],
        ["no login", { smtpUsername: false, smtpPassword: false }, "Testing"],
        ["no host, which means this one", { smtpHost: false }, "Testing"],
        ["an unused template", { customSubject: 0, customBody: false }, "The certificate expires"],
    ])("sends with values of another type: %s", async (_name, options: Settings, text) => {
        resolveTo(["127.0.0.1"]);
        const { port, commands, messages } = await startServer({ auth: "PLAIN" });
        expect(await send(port, options, text)).toBe("Sent Successfully.");
        expect(commands.filter((line) => line.startsWith("AUTH"))).toEqual([]);
        expect(messages[0]).not.toContain("DKIM-Signature");
    });

    test("escapes a value in an HTML body only if the template says so", async () => {
        const { port, messages } = await startServer();
        const text = "<b>&</b> Testing";
        const customBody = "{{ msg }} {{ msg | escape }}";
        await send(port, { customBody, htmlBody: true }, text);
        await send(port, { customBody }, text);
        const body = `${text} &lt;b&gt;&amp;&lt;/b&gt; Testing`;
        for (const [index, type] of ["text/html", "text/plain"].entries()) {
            expect(messages[index]).toContain(`Content-Type: ${type}; charset=utf-8`);
            expect(messages[index]).toContain(`\r\n\r\n${body}`);
        }
    });

    test("sends a login that is a number", async () => {
        const { port, commands } = await startServer({ auth: "PLAIN" });
        await send(port, { smtpUsername: 5, smtpPassword: 123 });
        expect(commands).toContain(`AUTH PLAIN ${Buffer.from("\u00005\u0000123").toString("base64")}`);
    });

    test("signs the message with DKIM", async () => {
        const { port, messages } = await startServer();
        const { privateKey } = generateKeyPairSync("rsa", {
            modulusLength: 2048,
            publicKeyEncoding: { type: "spki", format: "pem" },
            privateKeyEncoding: { type: "pkcs8", format: "pem" },
        });
        await send(port, {
            smtpDkimDomain: "mail.test",
            smtpDkimKeySelector: "key1",
            smtpDkimPrivateKey: privateKey,
            smtpDkimheaderFieldNames: "from:to:subject",
        });
        expect(messages[0]).toMatch(
            /^DKIM-Signature: v=1; a=rsa-sha256; c=relaxed\/relaxed; d=mail\.test;\s+q=dns\/txt; s=key1;/
        );
        expect(messages[0]).toContain("h=from:to:subject;");
    });

    test("uses STARTTLS if the server offers it, and checks the certificate", async () => {
        const { port, commands } = await startServer({ startTls: true, auth: "PLAIN" });
        const options = { smtpIgnoreSTARTTLS: false, smtpUsername: "user", smtpPassword: "s3cret" };
        expect(await failure(send(port, options))).toContain("self signed certificate");
        expect(commands.some((line) => line.includes("AUTH"))).toBe(false);
        expect(await send(port, { ...options, smtpIgnoreTLSError: true })).toBe("Sent Successfully.");
        expect(commands.filter((line) => line.includes("AUTH"))).toEqual([
            `TLS AUTH PLAIN ${Buffer.from("\0user\0s3cret").toString("base64")}`,
        ]);
    });

    test("uses TLS from the start if the setting says so", async () => {
        const { port, commands } = await startServer({ secure: true });
        expect(await failure(send(port, { smtpSecure: true }))).toContain("self signed certificate");
        expect(await send(port, { smtpSecure: true, smtpIgnoreTLSError: true })).toBe("Sent Successfully.");
        expect(commands).toContain("TLS DATA");
    });

    // Older versions did not always store "secure". A test cannot listen on port 465, so it looks at the connection.
    test.each([
        ["port 465", { smtpPort: 465 }, true],
        ["port 465 as text", { smtpPort: "465" }, true],
        ["port 587", { smtpPort: 587 }, false],
        ["port 465, but switched off", { smtpPort: 465, smtpSecure: false }, false],
    ])("chooses TLS from the port if nothing is stored: %s", async (_name, options, isSecure) => {
        const { smtpHost, smtpFrom, smtpTo } = settingsFor(0);
        const connections: Array<boolean> = [];
        const connect = spyOn(SMTPConnection.prototype, "connect").mockImplementation(function (this: SMTPConnection) {
            connections.push(this.secureConnection);
            this.emit("error", new Error("Not connected"));
        });
        cleanups.push(() => connect.mockRestore());
        const settings = { smtpHost, smtpFrom, smtpTo, ...options };
        expect(await failure(sendDirectly("smtp", settings, "Testing"))).toContain("Not connected");
        expect(connections).toEqual([isSecure]);
    });

    test.each([
        ["login", { AUTH: "535 bad login" }, "Invalid login: 535 bad login"],
        ["sender", { MAIL: "553 bad sender" }, "Mail command failed: 553 bad sender"],
        ["recipient", { RCPT: "550 no such user" }, "Can't send mail - all recipients were rejected: 550 no such user"],
    ])("reports a refused %s", async (_name, replies, message) => {
        const { port } = await startServer({ auth: "PLAIN", replies });
        expect(await failure(send(port, { smtpUsername: "account", smtpPassword: "s3cret" }))).toContain(message);
    });

    test("tries every address of the host", async () => {
        const { port } = await startServer();
        resolveTo(["127.0.0.2", "127.0.0.1"]);
        expect(await send(port, { smtpHost: "one.mail.test" })).toBe("Sent Successfully.");
    });

    test("gives the reason for each address if none accepts a connection", async () => {
        const { port } = await startServer();
        resolveTo(["127.0.0.2", "127.0.0.3"]);
        const registry = testRegistry({ primaryBaseURL: "https://monitor.test" });
        const notification = { type: "smtp", ...settingsFor(port), smtpHost: "none.mail.test" };
        const message = await failure(sendNotification(registry, notification, "Testing"));
        expect(message).toContain(`connect ECONNREFUSED 127.0.0.2:${port}`);
        expect(message).toContain(`connect ECONNREFUSED 127.0.0.3:${port}`);
    });
});

describe("SMTP monitor", () => {
    test("is up without a login", async () => {
        const { port, commands } = await startServer({ auth: "PLAIN" });
        expect(await verify(port, { smtpSecurity: "nostarttls" })).toMatchObject({
            status: UP,
            msg: "SMTP connection verifies successfully",
        });
        expect(commands.some((line) => line.startsWith("AUTH"))).toBe(false);
    });

    test("checks the certificate with STARTTLS and with TLS", async () => {
        const upgraded = await startServer({ startTls: true });
        const secure = await startServer({ secure: true });
        const message = "SMTP connection doesn't verify: Error: self signed certificate";
        expect(await failure(verify(upgraded.port, { smtpSecurity: "starttls" }))).toContain(message);
        expect(await failure(verify(secure.port, { smtpSecurity: "secure" }))).toContain(message);
        expect(await verify(upgraded.port, { smtpSecurity: "nostarttls" })).toMatchObject({ status: UP });
    });

    test("fails if STARTTLS is required and the server refuses it", async () => {
        const { port } = await startServer({ replies: { STARTTLS: "502 not here" } });
        expect(await failure(verify(port, { smtpSecurity: "starttls" }))).toContain("SMTP connection doesn't verify");
    });

    test("is up if the lookup and the greeting together take more than half of the timeout", async () => {
        const { port } = await startServer({ greetingDelay: 600 });
        resolveTo(["127.0.0.1"], 600);
        expect(await verify(port, { hostname: "slow.mail.test", timeout: 2 })).toMatchObject({ status: UP });
    });

    test("ends at its timeout if the lookup takes longer", async () => {
        const { port } = await startServer();
        resolveTo(["127.0.0.1"], 3000);
        const start = performance.now();
        const message = await failure(verify(port, { hostname: "slower.mail.test", timeout: 0.5 }));
        expect(message).toContain("SMTP connection doesn't verify");
        expect(performance.now() - start).toBeLessThan(2500);
    });

    describe("shows no secret of the monitor", () => {
        test("in the reasons of several addresses", async () => {
            const { port } = await startServer();
            resolveTo(["127.0.0.2", "127.0.0.3"]);
            const monitor = { hostname: "down.mail.test", port };
            const shown = await shownFailure(monitor);
            expect(shown).toStartWith("SMTP connection doesn't verify: Error: connect ECONNREFUSED 127.0.0.");
            expect(shown).toContain(`127.0.0.2:${port}`);
            expect(shown).toContain(`127.0.0.3:${port}`);
            // The password is part of only one of the reasons.
            expect(await shownFailure({ ...monitor, basic_auth_pass: `127.0.0.3:${port}` })).toBe(
                "SMTP connection doesn't verify: Error: Connection failed (ECONNREFUSED)"
            );
        });

        test("in the answer of the server", async () => {
            const { port } = await startServer({ replies: { STARTTLS: "502 no s3cretValue here" } });
            const monitor = { hostname: "127.0.0.1", port, smtpSecurity: "starttls" };
            expect(await shownFailure(monitor)).toContain("s3cretValue");
            const shown = await shownFailure({ ...monitor, basic_auth_pass: "s3cretValue" });
            expect(shown).toStartWith("SMTP connection doesn't verify: Error: Connection failed");
            expect(shown).not.toContain("s3cretValue");
        });
    });
});
