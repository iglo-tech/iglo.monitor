import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import { ContractServer, credentials, record, string, until } from "./harness";
import type { Client } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let addresses = 0;

/** Each client has its own address, because the tests log in more often than one address may. */
const connect = () => server.connect({ "x-forwarded-for": `198.51.100.${++addresses}` });
const countSessions = () => server.query("SELECT key FROM setting WHERE key LIKE 'session:%'").length;

afterAll(() => server?.dispose());
afterEach(() => expect(server.repeatedReplies()).toEqual([]));

function totp(uri: string, step = 0) {
    const secret = new URL(uri).searchParams.get("secret") ?? "";
    const bits = secret
        .split("")
        .map((letter) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(letter).toString(2).padStart(5, "0"))
        .join("");
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + step));
    const digest = createHmac("sha1", key).update(counter).digest();
    const code = digest.readUInt32BE(digest.readUInt8(digest.length - 1) & 0x0f) & 0x7f_ff_ff_ff;
    return String(code % 1_000_000).padStart(6, "0");
}

const alreadySetUp = "iglo.monitor has been initialized. If you want to run setup again, please delete the database.";
const incorrect = { ok: false, msg: "authIncorrectCreds", msgi18n: true };
const invalidToken = { ok: false, msg: "authInvalidToken", msgi18n: true };
const wrongPassword = { ok: false, msg: "Incorrect current password" };

describe("setup", () => {
    let visitor: Client;

    beforeAll(async () => {
        server = await ContractServer.start();
        visitor = await connect();
    });

    test("is announced to every client until an account exists", async () => {
        expect(visitor.events).toEqual([
            { event: "setup", args: [] },
            { event: "loginRequired", args: [] },
        ]);
        expect(await visitor.request("needSetup")).toBe(true);
    });

    test("rejects a missing or overlong username and a weak password", async () => {
        const invalid = { ok: false, msg: "Invalid username", msgi18n: false };
        expect(await visitor.request("setup", " ", credentials.password)).toEqual(invalid);
        expect(await visitor.request("setup", "x".repeat(256), credentials.password)).toEqual(invalid);
        expect(await visitor.request("setup", null, credentials.password)).toEqual(invalid);
        expect(await visitor.request("setup", "admin", "123")).toEqual({
            ok: false,
            msg: "passwordTooWeak",
            msgi18n: true,
        });
        for (const password of [null, 1_234_567_890, ["Abc12345!@"], { length: 10 }]) {
            expect<unknown>([password, await visitor.request("setup", "admin", password)]).toEqual([
                password,
                { ok: false, msg: "passwordTooWeak", msgi18n: true },
            ]);
        }
        expect(server.query("SELECT * FROM user")).toEqual([]);
    });

    test("creates one account, once", async () => {
        expect(await visitor.request("setup", ` ${credentials.username} `, credentials.password)).toEqual({
            ok: true,
            msg: "successAdded",
            msgi18n: true,
        });
        expect(server.query("SELECT * FROM user")).toEqual([
            {
                id: 1,
                username: credentials.username,
                password: expect.stringMatching(/^\$argon2id\$/),
                active: 1,
                timezone: null,
                twofa_secret: null,
                twofa_status: 0,
                twofa_last_token: null,
            },
        ]);
        expect(await visitor.request("needSetup")).toBe(false);
        expect(await visitor.request("setup", "second", credentials.password)).toEqual({
            ok: false,
            msg: alreadySetUp,
            msgi18n: false,
        });
        const next = await connect();
        expect(next.events).toEqual([{ event: "loginRequired", args: [] }]);
    });
});

describe("login", () => {
    beforeAll(async () => {
        const client = await connect();
        await client.login();
        expect(await client.request("setSettings", { trustProxy: true }, "")).toMatchObject({ ok: true });
    });

    test("refuses wrong credentials in one way", async () => {
        const client = await connect();
        expect(await client.request("login", { ...credentials, password: "wrong" })).toEqual(incorrect);
        expect(await client.request("login", { ...credentials, username: "nobody" })).toEqual(incorrect);
        expect(await client.request("login", { ...credentials, password: null })).toEqual(incorrect);
        for (const sent of ["text", 1, true, [], {}, { username: { toString: 1 }, password: [] }]) {
            expect<unknown>([sent, await client.request("login", sent)]).toEqual([sent, incorrect]);
        }
        expect(await client.request("getTags")).toEqual({ ok: false, msg: "You are not logged in." });
    });

    test("lets a person in after several wrong attempts from one address", async () => {
        const client = await connect();
        for (let attempt = 0; attempt < 10; attempt++) {
            expect(await client.request("login", { ...credentials, password: "wrong" })).toEqual(incorrect);
        }
        expect(await client.request("login", credentials)).toMatchObject({ ok: true });
    });

    test("returns a token and sends the dashboard state before the reply", async () => {
        const client = await connect();
        const mark = client.mark();
        const { reply, before } = await client.exchange("login", {
            ...credentials,
            username: ` ${credentials.username} `,
        });
        expect(reply).toEqual({ ok: true, token: expect.any(String) });

        const claims: unknown = JSON.parse(
            Buffer.from(string(record(reply).token).split(".")[1], "base64url").toString()
        );
        const { sid } = record(claims);
        expect(claims).toEqual({
            username: credentials.username,
            h: expect.stringMatching(/^[\da-f]{32}$/),
            sid: expect.any(String),
        });
        expect(server.query("SELECT value FROM setting WHERE key = ?", `session:${string(sid)}`)).toEqual([
            { value: "1" },
        ]);

        expect(before[0]).toEqual({ event: "monitorList", args: [{}] });
        expect(before.at(-1)).toEqual({ event: "initServerTimezone", args: [] });
        expect(Object.fromEntries(before.map(({ event, args }) => [event, args]))).toEqual({
            monitorList: [{}],
            info: [
                {
                    primaryBaseURL: null,
                    serverTimezone: expect.any(String),
                    serverTimezoneOffset: expect.stringMatching(/^[+-]\d\d:\d\d$/),
                    isServerTimezoneFromEnvironment: false,
                    version: expect.stringMatching(/^\d+\.\d+\.\d+/),
                    latestVersion: null,
                    isContainer: false,
                    dbType: "sqlite",
                    runtime: {
                        name: "bun",
                        version: expect.stringMatching(/^\d+\.\d+/),
                        platform: process.platform,
                        arch: process.arch,
                    },
                },
            ],
            maintenanceList: [{}],
            notificationList: [[]],
            proxyList: [[]],
            dockerHostList: [[]],
            apiKeyList: [[]],
            remoteBrowserList: [[]],
            monitorTypeList: [expect.any(Object)],
            initServerTimezone: [],
        });
        expect(before).toHaveLength(10);
        expect(client.since(mark, "monitorTypeList")).toMatchSnapshot("monitorTypeList");
    });

    test("stores the browser's timezone once", async () => {
        const client = await connect();
        await client.login();
        const mark = client.mark();
        client.send("initServerTimezone", "Asia/Kathmandu");
        const [info] = await client.next(mark, "info");
        expect(info).toMatchObject({ serverTimezone: "Asia/Kathmandu", serverTimezoneOffset: "+05:45" });
        expect(
            server.query("SELECT key, value, type FROM setting WHERE key LIKE '%erverTimezone' ORDER BY key")
        ).toEqual([
            { key: "initServerTimezone", value: "true", type: null },
            { key: "serverTimezone", value: '"Asia/Kathmandu"', type: "general" },
        ]);
        const later = await connect();
        await later.login();
        expect(later.since(0, "initServerTimezone")).toEqual([]);
    });

    test("accepts a stored token until its session ends", async () => {
        const first = await connect();
        const token = await first.login();
        const second = await connect();
        const { reply, before } = await second.exchange("loginByToken", token);
        expect(reply).toEqual({ ok: true });
        expect(before.map(({ event }) => event).sort()).toEqual([
            "apiKeyList",
            "dockerHostList",
            "info",
            "maintenanceList",
            "monitorList",
            "monitorTypeList",
            "notificationList",
            "proxyList",
            "remoteBrowserList",
        ]);
        expect(await second.request("twoFAStatus")).toEqual({ ok: true, status: false });

        expect(await first.request("logout")).toBeUndefined();
        await until(() => second.closed, "the other socket of the session to close");
        expect(first.closed).toBe(false);
        expect(await first.request("twoFAStatus")).toEqual({ ok: false, msg: "You are not logged in." });
        expect(await first.request("loginByToken", token)).toEqual(invalidToken);
    });

    test.each(["login", "loginByToken"])(
        "%s ends the size limit for messages, and a logout starts it",
        async (event) => {
            const token = await (await connect()).login();
            const long = "x".repeat(64 * 1024);
            async function expectClosed(client: Client) {
                const replies = client.track("getMonitor", long);
                await until(() => client.closed, "the connection to close");
                expect(replies).toEqual([]);
            }

            await expectClosed(await connect());
            const client = await connect();
            expect(await client.request(event, event === "login" ? credentials : token)).toMatchObject({ ok: true });
            expect(await client.request("getMonitor", long)).toMatchObject({ ok: false, msg: "monitorNotFound" });
            await client.request("logout");
            await expectClosed(client);
        }
    );

    test("a large monitor can be saved, and only a message over 4 MiB ends the connection", async () => {
        const client = await connect();
        await client.login();
        const body = JSON.stringify(
            Array.from({ length: 25_000 }, (_, id) => ({ id, note: 'He said "hello" to all of them' }))
        );
        const tlsCa = `${"A".repeat(64)}\n`.repeat(4000);
        const fields = { type: "http", active: false, httpBodyEncoding: "json", method: "POST", body, tlsCa };
        const payload = monitorPayload(fields);
        expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(1_600_000);
        const added = record(await client.request("add", payload));
        expect(added).toMatchObject({ ok: true });
        const { monitor } = record(await client.request("getMonitor", added.monitorID));
        const stored = record(monitor);
        expect(stored.body === body && stored.tlsCa === tlsCa).toBe(true);
        expect(await client.request("deleteMonitor", added.monitorID, false)).toMatchObject({ ok: true });

        const other = await connect();
        await other.login();
        const replies = client.track("getMonitor", "x".repeat(4 * 1024 * 1024));
        await until(() => client.closed, "the connection to close");
        expect(replies).toEqual([]);
        expect(await other.request("twoFAStatus")).toMatchObject({ ok: true });
    });

    test("a frame over 64 KiB or a compressed one ends the connection, also after a login", async () => {
        const token = await (await connect()).login();
        for (const frame of ["x".repeat(64 * 1024), "x".repeat(64 * 1024 + 1)]) {
            const client = await connect();
            expect(await client.request("loginByToken", token)).toMatchObject({ ok: true });
            client.sendRaw(frame);
            if (frame.length > 64 * 1024) {
                await until(() => client.closed, "the connection to close");
            } else {
                await until(() => client.errors.length > 0, "an answer");
                expect(client.errors.splice(0)).toEqual([{ type: "error", message: "Invalid JSON WebSocket message" }]);
            }
        }

        const handshake = await fetch(`${server.url}/ws`, {
            headers: {
                connection: "Upgrade",
                upgrade: "websocket",
                "sec-websocket-version": "13",
                "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
                "sec-websocket-extensions": "permessage-deflate; client_max_window_bits",
            },
        });
        expect(handshake.status).toBe(101);
        expect(handshake.headers.get("sec-websocket-extensions")).toBeNull();
    });

    test("an address has 128 places before a login, and its logged-in clients take none", async () => {
        const headers = { "x-forwarded-for": "2001:db8:1::1" };
        const others = { "x-forwarded-for": "2001:db8:1::2" };
        const token = await (await connect()).login();
        for (const _ of Array.from({ length: 3 })) {
            expect(await (await server.connect(headers)).request("loginByToken", token)).toMatchObject({ ok: true });
        }
        const clients = await Promise.all(Array.from({ length: 128 }, () => server.connect(headers)));
        expect(clients.filter(({ closed }) => closed)).toEqual([]);
        const next = await server.connect(others);
        await until(() => clients.some(({ closed }) => closed), "the oldest connection to close");
        expect(clients.filter(({ closed }) => closed)).toHaveLength(1);
        expect(await next.request("loginByToken", token)).toMatchObject({ ok: true });
        await server.connect(others);
        expect(clients.filter(({ closed }) => closed)).toHaveLength(1);
        clients.forEach((client) => client.close());
    });

    test("many tabs log in at once, and too many messages before a login are refused for a moment", async () => {
        const headers = { "x-forwarded-for": "2001:db8:4::1" };
        const token = await (await connect()).login();
        const tabs = await Promise.all(Array.from({ length: 32 }, () => server.connect(headers)));
        const logins = await Promise.all(tabs.map((tab) => tab.request("loginByToken", token)));
        expect(logins).toHaveLength(32);
        for (const login of logins) {
            expect(login).toMatchObject({ ok: true });
        }

        const visitor = await server.connect(headers);
        for (const _ of Array.from({ length: 5 })) {
            expect(await visitor.request("login", { username: credentials.username, password: "wrong" })).toMatchObject(
                {
                    msg: "authIncorrectCreds",
                }
            );
        }
        const client = await server.connect(headers);
        const refusal = await until(
            () =>
                client.request("needSetup").then(
                    () => undefined,
                    (error: unknown) => error
                ),
            "a refusal"
        );
        expect(refusal).toEqual(new Error("Too frequently, try again later."));
        await Bun.sleep(1000);
        const again = await server.connect(headers);
        expect(await again.request("login", credentials)).toMatchObject({ ok: true });
        [...tabs, visitor, client, again].forEach((each) => each.close());
    });

    test("pages with a token log in again although others use up the limit of their address", async () => {
        const headers = { "x-forwarded-for": "2001:db8:5::1" };
        const token = await (await connect()).login();
        const former = await connect();
        const ended = await former.login();
        await former.request("logout");
        const others: Array<Client> = [];
        const isDone = new AbortController();
        /** 100 messages at once and then 100 a second, over 50 new connections a second. */
        const busy = (async () => {
            for (let count = 100; !isDone.signal.aborted; count = 2) {
                void server.connect(headers).then(
                    (client) => {
                        others.push(client);
                        Array.from({ length: count }).forEach(() => client.sendRaw(""));
                    },
                    () => {}
                );
                await Bun.sleep(20);
            }
        })();
        await Bun.sleep(1000);
        /** Tries again after 2 seconds, as the page does. */
        const reload = async (by = token, tries = 4): Promise<boolean> => {
            const client: Client | undefined = await server.connect(headers).catch(() => undefined);
            const reply = await client?.request("loginByToken", by).catch(() => undefined);
            client?.close();
            if (reply !== undefined) {
                return record(reply).ok === true;
            }
            await Bun.sleep(2000);
            return tries > 1 && reload(by, tries - 1);
        };
        for (const count of [10, 32]) {
            const pages = await Promise.all(Array.from({ length: count }, () => reload()));
            expect(pages.filter(Boolean)).toHaveLength(count);
        }

        expect(await reload(ended)).toBe(false);

        const visitor = await server.connect({ "x-forwarded-for": "2001:db8:6::1" });
        expect(await visitor.request("login", credentials)).toMatchObject({ ok: true });
        isDone.abort();
        await busy;
        await Bun.sleep(1000);
        const again = await server.connect(headers);
        expect(await again.request("login", credentials)).toMatchObject({ ok: true });
        for (const client of others) {
            client.errors.splice(0);
            client.close();
        }
        visitor.close();
        again.close();
    });

    test("only a change of the account resets the age of a connection", async () => {
        const headers = { "x-forwarded-for": "2001:db8:1::3" };
        const token = await (await connect()).login();
        const clients: Array<Client> = [];
        for (const _ of Array.from({ length: 127 })) {
            clients.push(await server.connect(headers));
        }
        const user = await server.connect(headers);
        await clients[0]?.request("logout");
        const next = await server.connect(headers);
        await until(() => clients.some(({ closed }) => closed), "the oldest connection to close");
        expect(clients.map(({ closed }) => closed).indexOf(true)).toBe(0);
        expect(await user.request("loginByToken", token)).toMatchObject({ ok: true });
        [...clients, user, next].forEach((client) => client.close());
    });

    test("a client that leaves during its login disturbs nobody", async () => {
        const other = await connect();
        await other.login();
        const before = countSessions();
        const leaving = await connect();
        const replies = leaving.track("login", credentials);
        leaving.close();

        // The login ends or goes on without the client, which never gets its token.
        await until(() => leaving.closed, "the client to be gone");
        expect(replies).toEqual([]);
        expect(await other.request("twoFAStatus")).toEqual({ ok: true, status: false });
        expect(other.closed).toBe(false);
        expect(await (await connect()).login()).toBeString();
        expect(countSessions() - before).toBeOneOf([1, 2]);
    });

    test("refuses malformed, forged and inactive tokens", async () => {
        const client = await connect();
        const token = await client.login();
        const [header, claims] = token.split(".");
        const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${claims}.`;
        const stranger = await connect();
        for (const forged of ["", null, 1, [token], "a.b.c", `${header}.${claims}.AAAA`, unsigned]) {
            expect(await stranger.request("loginByToken", forged)).toEqual(invalidToken);
        }
        expect(await stranger.request("getTags")).toMatchObject({ ok: false });
    });
});

describe("two-factor authentication", () => {
    test("is prepared, verified, saved, required at login, and disabled", async () => {
        const { password } = credentials;
        const client = await connect();
        await client.login();

        expect(await client.request("prepare2FA", "wrong")).toEqual(wrongPassword);
        expect(await client.request("verifyToken", "000000", password)).toEqual({
            ok: false,
            msg: "Prepare 2FA before verifying a token",
        });
        const prepared = await client.request("prepare2FA", password);
        expect(prepared).toEqual({
            ok: true,
            uri: expect.stringMatching(/^otpauth:\/\/totp\/iglo\.monitor:contract-admin\?secret=[A-Z2-7]+$/),
        });
        const uri = string(record(prepared).uri);

        expect(await client.request("save2FA", password)).toEqual({
            ok: false,
            msg: "Verify the 2FA token before enabling 2FA",
        });
        expect(await client.request("verifyToken", totp(uri, 100), password)).toEqual({
            ...invalidToken,
            valid: false,
        });
        expect(await client.request("verifyToken", totp(uri), "wrong")).toEqual(wrongPassword);
        const used = totp(uri);
        expect(await client.request("verifyToken", used, password)).toEqual({ ok: true, valid: true });
        expect(await client.request("twoFAStatus")).toEqual({ ok: true, status: false });
        expect(await client.request("save2FA", "wrong")).toEqual(wrongPassword);
        expect(await client.request("save2FA", password)).toEqual({ ok: true, msg: "2faEnabled", msgi18n: true });
        expect(await client.request("twoFAStatus")).toEqual({ ok: true, status: true });
        expect(server.row("SELECT twofa_status, twofa_last_token FROM user")).toEqual({
            twofa_status: 1,
            twofa_last_token: used,
        });
        expect(await client.request("prepare2FA", password)).toEqual({
            ok: false,
            msg: "2faAlreadyEnabled",
            msgi18n: true,
        });

        const next = await connect();
        expect(await next.request("login", credentials)).toEqual({ tokenRequired: true });
        expect(await next.request("login", { ...credentials, token: used })).toEqual(invalidToken);
        expect(await next.request("twoFAStatus")).toMatchObject({ ok: false });
        expect(await next.request("login", { ...credentials, token: totp(uri, 1) })).toEqual({
            ok: true,
            token: expect.any(String),
        });

        expect(await next.request("disable2FA", "wrong")).toEqual(wrongPassword);
        expect(await next.request("disable2FA", password)).toEqual({ ok: true, msg: "2faDisabled", msgi18n: true });
        expect(await next.request("twoFAStatus")).toEqual({ ok: true, status: false });
    });
});

describe("sessions and passwords", () => {
    test("a password change ends every other session and returns a new token", async () => {
        const client = await connect();
        const oldToken = await client.login();
        const other = await connect();
        await other.login();
        const change = (currentPassword: unknown, newPassword: string) =>
            client.request("changePassword", { currentPassword, newPassword });

        expect(await change(credentials.password, "")).toEqual({
            ok: false,
            msg: "Invalid new password",
            msgi18n: false,
        });
        expect(await change(credentials.password, "abc")).toEqual({ ok: false, msg: "passwordTooWeak", msgi18n: true });
        expect(await change("wrong", "contract-password-2")).toEqual({ ...wrongPassword, msgi18n: false });
        expect(await change(null, "contract-password-2")).toEqual({
            ok: false,
            msg: "Wrong data type?",
            msgi18n: false,
        });

        const mark = other.mark();
        const reply = await change(credentials.password, "contract-password-2");
        expect(reply).toEqual({
            ok: true,
            token: expect.any(String),
            msg: "successAuthChangePassword",
            msgi18n: true,
        });
        expect(server.query("SELECT value FROM setting WHERE key LIKE 'session:%'")).toHaveLength(1);
        expect(await other.next(mark, "refresh")).toEqual([]);
        await until(() => other.closed, "the other session to close");

        const next = await connect();
        expect(await next.request("login", credentials)).toEqual(incorrect);
        expect(await next.request("loginByToken", oldToken)).toEqual(invalidToken);
        expect(await next.request("loginByToken", record(reply).token)).toEqual({ ok: true });
        expect(await change("contract-password-2", credentials.password)).toMatchObject({ ok: true });
    });

    test("disconnectOtherSocketClients keeps only the caller", async () => {
        const client = await connect();
        await client.login();
        const other = await connect();
        const token = await other.login();
        const stranger = await connect();
        const mark = other.mark();
        client.send("disconnectOtherSocketClients");
        await other.next(mark, "refresh");
        await until(() => other.closed, "the other socket to close");
        expect([client.closed, stranger.closed]).toEqual([false, false]);
        expect(await stranger.request("loginByToken", token)).toEqual({ ok: true });
    });

    test.each([null, ""])(
        "a missing signing secret (%p) is created at the start, and ends the sessions",
        async (value) => {
            const secret = () => server.row("SELECT value FROM setting WHERE key = 'jwtSecret'")?.value;
            const token = await (await connect()).login();
            await server.restart(() => server.execute("UPDATE setting SET value = ? WHERE key = 'jwtSecret'", value));
            const created = secret();
            expect(created).toMatch(/^[A-Za-z0-9]{64}$/);

            const client = await connect();
            expect(await client.request("loginByToken", token)).toEqual(invalidToken);
            const next = await client.login();
            await server.restart();
            expect(secret()).toBe(created);
            expect(await (await connect()).request("loginByToken", next)).toEqual({ ok: true });
        }
    );

    test("settings saves are applied in the order in which they arrive", async () => {
        const client = await server.connect();
        await client.login();
        const saves = await Promise.all([
            client.request("setSettings", { disableAuth: true }, credentials.password),
            client.request("setSettings", { disableAuth: false }, ""),
        ]);
        expect(saves).toMatchObject([{ ok: true }, { ok: true }]);
        expect(await client.request("getSettings")).toMatchObject({ ok: true, data: { disableAuth: false } });
    });

    test("disabled authentication logs every client in", async () => {
        const client = await connect();
        await client.login();
        expect(await client.request("setSettings", { disableAuth: true }, "wrong")).toEqual(wrongPassword);
        expect(await client.request("setSettings", { disableAuth: true }, credentials.password)).toMatchObject({
            ok: true,
        });
        const visitor = await connect();
        expect(visitor.since(0).map(({ event }) => event)[0]).toBe("monitorList");
        expect(await visitor.next(0, "autoLogin")).toEqual([]);
        expect(visitor.since(0, "loginRequired")).toEqual([]);
        expect(await visitor.request("twoFAStatus")).toEqual({ ok: true, status: false });

        const mark = visitor.mark();
        expect(await client.request("setSettings", { disableAuth: false }, "")).toMatchObject({ ok: true });
        await visitor.next(mark, "refresh");
        await until(() => visitor.closed, "the automatic login to close");
        const next = await connect();
        expect(await next.next(0, "loginRequired")).toEqual([]);
        expect(next.since(0, "setup")).toEqual([]);
    });
});
