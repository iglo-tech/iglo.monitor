import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ContractServer, credentials, number, projectRoot, record, string, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
let secondSession: Client;

const saved = { ok: true, msg: "Saved.", msgi18n: true };
const deleted = { ok: true, msg: "successDeleted", msgi18n: true };
const sqlDate = expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);

type Exchange = Awaited<ReturnType<Client["exchange"]>>;

/** Runs an action and returns its reply with the list event that it causes in every session of the user. */
async function withList(
    name: string,
    action: () => Promise<Exchange>,
    order: "list first" | "reply first" = "list first"
) {
    const secondMark = await secondSession.settle();
    const { reply: value, before, position } = await action();
    const reply = record(value);
    const early = before.filter(({ event }) => event === name);
    expect(early).toHaveLength(order === "list first" ? 1 : 0);
    const [list] = early[0]?.args ?? (await client.next(position, name));
    expect(await secondSession.next(secondMark, name)).toEqual([list]);
    return { reply, list };
}

/** What the settings have changed outside of the database of a server with a fake `sudo`. */
const effectsOf = (container: ContractServer) => ({
    nscd: fs.readFileSync(path.join(container.dataDir, "sudo.log"), "utf8").trim().split("\n"),
    chromeResets: container.output().split("Resetting Chrome").length - 1,
});

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({
        programs: {
            apprise: "exit 0",
            // Keeps running like a tunnel does, and reports its arguments and its token the way cloudflared logs.
            cloudflared: 'echo "started $* with $TUNNEL_TOKEN" >&2; exec sleep 60',
        },
    }));
    secondSession = await server.connect();
    await secondSession.login();
});

afterAll(() => server?.dispose());
afterEach(() => expect(server.repeatedReplies()).toEqual([]));

describe("settings", () => {
    test("are stored under the general type, returned, and announced with info", async () => {
        const data = {
            checkUpdate: false,
            checkBeta: false,
            keepDataPeriodDays: 90,
            serverTimezone: "Asia/Tokyo",
            primaryBaseURL: "https://monitor.test",
            trustProxy: false,
            disableAuth: false,
            nscd: true,
            dnsCache: false,
            chromeExecutable: "",
            tlsExpiryNotifyDays: [3, 9],
            domainExpiryNotifyDays: [5],
        };
        const mark = client.mark();
        expect(await client.request("setSettings", data, "")).toEqual(saved);
        expect((await client.next(mark, "info"))[0]).toEqual({
            primaryBaseURL: "https://monitor.test",
            serverTimezone: "Asia/Tokyo",
            serverTimezoneOffset: "+09:00",
            isServerTimezoneFromEnvironment: false,
            version: expect.stringMatching(/^\d+\.\d+\.\d+/),
            latestVersion: null,
            isContainer: false,
            dbType: "sqlite",
            runtime: expect.any(Object),
        });
        await client.next(mark, "maintenanceList");

        const reply = record(await client.request("getSettings"));
        expect(reply).toEqual({ ok: true, data: expect.objectContaining(data) });
        for (const [key, value] of Object.entries(data)) {
            expect([key, server.row("SELECT type, value FROM setting WHERE key = ?", key)]).toEqual([
                key,
                { type: "general", value: JSON.stringify(value) },
            ]);
        }
    });

    test("a request changes only what it names, also outside of the database", async () => {
        const { server: container, client: owner } = await ContractServer.startWithAdmin({
            env: { IGLO_MONITOR_IS_CONTAINER: "1" },
            programs: { sudo: 'echo "$*" >> "$HOME/sudo.log"' },
        });
        await container.during(async () => {
            const save = async (data: Fields) => expect(await owner.request("setSettings", data, "")).toEqual(saved);
            await save({ nscd: true, chromeExecutable: "/usr/bin/chromium", keepDataPeriodDays: 90 });
            const before = effectsOf(container);

            await save({ primaryBaseURL: "https://monitor.test" });
            expect(effectsOf(container)).toEqual(before);
            expect(await owner.request("getSettings")).toMatchObject({
                data: {
                    nscd: true,
                    chromeExecutable: "/usr/bin/chromium",
                    keepDataPeriodDays: 90,
                    primaryBaseURL: "https://monitor.test",
                },
            });

            await save({ nscd: false, chromeExecutable: "" });
            expect(effectsOf(container)).toEqual({
                nscd: [...before.nscd, "service nscd stop"],
                chromeResets: before.chromeResets + 1,
            });
        });
    });

    test("never return or overwrite a value of another type", async () => {
        const secret = server.row("SELECT type, value FROM setting WHERE key = 'jwtSecret'");
        expect(secret).toEqual({ type: null, value: expect.any(String) });
        expect(await client.request("setSettings", { jwtSecret: "stolen" }, "")).toEqual(saved);
        expect(server.row("SELECT type, value FROM setting WHERE key = 'jwtSecret'")).toEqual(secret);
        expect(record(record(await client.request("getSettings")).data)).not.toHaveProperty("jwtSecret");
    });

    test("a request with an invalid timezone changes nothing, and a valid one is applied", async () => {
        const values = { keepDataPeriodDays: 90, serverTimezone: "Asia/Tokyo" };
        expect(await client.request("setSettings", values, "")).toEqual(saved);
        const before = await client.request("getSettings");
        expect(before).toMatchObject({ ok: true, data: values });
        expect(
            await client.request("setSettings", { keepDataPeriodDays: 77, serverTimezone: "Mars/Base" }, "")
        ).toEqual({
            ok: false,
            msg: "Invalid timezone:Mars/Base",
        });
        expect(await client.request("getSettings")).toEqual(before);

        const mark = client.mark();
        const valid = { keepDataPeriodDays: 77, serverTimezone: "UTC" };
        expect(await client.request("setSettings", valid, "")).toEqual(saved);
        expect((await client.next(mark, "info"))[0]).toMatchObject({
            serverTimezone: "UTC",
            serverTimezoneOffset: "+00:00",
        });
        expect(await client.request("getSettings")).toMatchObject({ ok: true, data: valid });
    });

    test("turning authentication on logs out the other sessions, unless the timezone is refused", async () => {
        expect(await client.request("setSettings", { disableAuth: true }, credentials.password)).toEqual(saved);
        const mark = secondSession.mark();
        expect(await client.request("setSettings", { disableAuth: false, serverTimezone: "Mars/Base" }, "")).toEqual({
            ok: false,
            msg: "Invalid timezone:Mars/Base",
        });
        expect(await secondSession.request("getSettings")).toMatchObject({ ok: true, data: { disableAuth: true } });

        expect(await client.request("setSettings", { disableAuth: false, serverTimezone: "UTC" }, "")).toEqual(saved);
        await secondSession.next(mark, "refresh");
        await until(() => secondSession.closed, "the other session was not closed");
        secondSession = await server.connect();
        await secondSession.login();
    });
});

describe("notifications", () => {
    test("are saved, changed and deleted, with their list sent each time", async () => {
        const config = { name: "Hook", type: "webhook", webhookURL: "https://hook.test/", isDefault: true };
        const created = await withList("notificationList", () => client.exchange("addNotification", config, null));
        const id = number(created.reply.id);
        expect(created.reply).toEqual({ ...saved, id });
        const row = {
            id,
            name: "Hook",
            active: true,
            user_id: 1,
            is_default: 1,
            config: JSON.stringify({ ...config, applyExisting: false, resendInterval: 0 }),
        };
        expect(created.list).toEqual([{ ...row, isDefault: true }]);
        expect(server.query("SELECT * FROM notification")).toEqual([{ ...row, active: 1 }]);

        const changed = { ...config, name: "Changed", isDefault: false, resendInterval: "15" };
        const edited = await withList("notificationList", () => client.exchange("addNotification", changed, id));
        expect(edited.reply).toEqual({ ...saved, id });
        expect(edited.list).toEqual([
            {
                ...row,
                name: "Changed",
                is_default: 0,
                isDefault: false,
                config: JSON.stringify({ ...changed, resendInterval: 15, applyExisting: false }),
            },
        ]);

        const removed = await withList("notificationList", () => client.exchange("deleteNotification", id));
        expect(removed).toEqual({ reply: deleted, list: [] });
        expect(server.query("SELECT * FROM notification")).toEqual([]);
    });

    test("can be put on every existing monitor", async () => {
        const monitor = record(await client.request("add", monitorPayload({ type: "manual", active: false })));
        const reply = record(
            await client.request("addNotification", { name: "All", type: "webhook", applyExisting: true }, null)
        );
        expect(server.query("SELECT monitor_id, notification_id FROM monitor_notification")).toEqual([
            { monitor_id: number(monitor.monitorID), notification_id: number(reply.id) },
        ]);
        await client.request("deleteNotification", reply.id);
        expect(server.query("SELECT * FROM monitor_notification")).toEqual([]);
    });

    test("refuse an unknown ID and an invalid resend interval", async () => {
        const missing = { ok: false, msg: "notification not found" };
        expect(await client.request("addNotification", { name: "x", type: "webhook" }, 999)).toEqual(missing);
        expect(await client.request("deleteNotification", 999)).toEqual(missing);
        expect(
            await client.request("addNotification", { name: "x", type: "webhook", resendInterval: -1 }, null)
        ).toEqual({ ok: false, msg: "Resend interval must be a non-negative integer number of minutes" });
        expect(server.query("SELECT * FROM notification")).toEqual([]);
    });

    test("testNotification sends one message, or returns the error of the provider", async () => {
        const config = { name: "Hook", type: "webhook", webhookURL: "https://hook.test/", webhookContentType: "json" };
        server.outbound.respond = () => new Response("ok");
        expect(await client.request("testNotification", config)).toEqual({ ok: true, msg: "Sent Successfully." });
        expect(server.outbound.requests.filter(({ url }) => url === "https://hook.test/")).toHaveLength(1);
        server.outbound.respond = () => new Response("broken", { status: 500 });
        expect(await client.request("testNotification", config)).toMatchObject({
            ok: false,
            msg: expect.stringContaining("500"),
        });
        expect(await client.request("testNotification", { name: "x", type: "no-such-provider" })).toEqual({
            ok: false,
            msg: "Notification type is not supported",
        });
        expect(server.query("SELECT * FROM notification")).toEqual([]);
    });

    test("checkApprise finds the program and getWebpushVapidPublicKey keeps one key pair", async () => {
        expect(await client.request("checkApprise")).toBe(true);
        const replies = await Promise.all([
            client.request("getWebpushVapidPublicKey"),
            client.request("getWebpushVapidPublicKey"),
        ]);
        const key = JSON.parse(
            string(server.row("SELECT value FROM setting WHERE key = 'webpushPublicVapidKey'").value)
        );
        expect(key).toMatch(/^[\w-]{87}$/);
        expect(replies).toEqual([
            { ok: true, msg: key },
            { ok: true, msg: key },
        ]);
    });
});

describe("proxies, Docker hosts and remote browsers", () => {
    test("a proxy is saved, made the default, applied to monitors and deleted", async () => {
        const values = { protocol: "http", host: "proxy.test", port: 8080, auth: true, username: "u", password: "p" };
        const first = await withList("proxyList", () =>
            client.exchange("addProxy", { ...values, active: true, default: true }, null)
        );
        const firstID = number(first.reply.id);
        expect(first.reply).toEqual({ ...saved, id: firstID });
        expect(first.list).toMatchSnapshot([{ created_date: sqlDate }], "proxyList");

        const mark = client.mark();
        const second = await withList("proxyList", () =>
            client.exchange(
                "addProxy",
                { ...values, auth: false, active: true, default: true, applyExisting: true },
                null
            )
        );
        const secondID = number(second.reply.id);
        const [monitors] = await client.next(mark, "monitorList");
        expect(Object.values(record(monitors)).map((monitor) => record(monitor).proxyId)).toEqual([secondID]);
        expect(server.query('SELECT id, "default" AS chosen FROM proxy')).toEqual([
            { id: firstID, chosen: 0 },
            { id: secondID, chosen: 1 },
        ]);

        const edited = await withList("proxyList", () =>
            client.exchange("addProxy", { ...values, host: "changed.test", active: true, default: false }, firstID)
        );
        expect(edited.list).toMatchObject([{ id: firstID, host: "changed.test" }, { id: secondID }]);

        const removed = await withList("proxyList", () => client.exchange("deleteProxy", secondID));
        expect(removed.reply).toEqual(deleted);
        expect(removed.list).toMatchObject([{ id: firstID }]);
        expect(server.query("SELECT proxy_id FROM monitor")).toEqual([{ proxy_id: null }]);
        expect(await client.request("deleteProxy", secondID)).toEqual({ ok: false, msg: "proxy not found" });
        expect(await client.request("addProxy", { ...values, protocol: "ftp" }, null)).toMatchObject({ ok: false });
        await client.request("deleteProxy", firstID);
    });

    test("a Docker host is saved, changed, deleted and tested", async () => {
        const values = { name: "Host", dockerType: "tcp", dockerDaemon: "tcp://docker.test:2375" };
        const created = await withList("dockerHostList", () => client.exchange("addDockerHost", values, null));
        const id = number(created.reply.id);
        expect(created).toEqual({ reply: { ...saved, id }, list: [{ id, userID: 1, ...values }] });
        const changed = { ...values, name: "Changed" };
        expect((await withList("dockerHostList", () => client.exchange("addDockerHost", changed, id))).list).toEqual([
            { id, userID: 1, ...changed },
        ]);

        server.outbound.requests.length = 0;
        const bodies = [[], [{ ImageID: "a" }, { ImageID: "b" }], { not: "docker" }];
        const replies = [];
        for (const body of bodies) {
            server.outbound.respond = () => Response.json(body);
            replies.push(await client.request("testDockerHost", values));
        }
        expect(replies).toEqual([
            { ok: true, msg: "Connected Successfully, but there are no containers?" },
            { ok: true, msg: "Connected Successfully. Amount of containers: 2" },
            { ok: false, msg: "Invalid Docker response, is it Docker really a daemon?" },
        ]);
        expect(server.outbound.requests.map(({ method, url }) => `${method} ${url}`)).toEqual(
            bodies.map(() => "GET http://docker.test:2375/containers/json?all=true")
        );

        const socketPath = path.join(server.dataDir, "docker.sock");
        const daemon = Bun.serve({ unix: socketPath, fetch: () => Response.json([{ ImageID: "a" }]) });
        expect(await client.request("testDockerHost", { dockerType: "socket", dockerDaemon: socketPath })).toEqual({
            ok: true,
            msg: "Connected Successfully. Amount of containers: 1",
        });
        await daemon.stop(true);

        const removed = await withList("dockerHostList", () => client.exchange("deleteDockerHost", id));
        expect(removed).toEqual({ reply: deleted, list: [] });
        const missing = { ok: false, msg: "docker host not found" };
        expect(await client.request("deleteDockerHost", id)).toEqual(missing);
        expect(await client.request("addDockerHost", values, id)).toEqual(missing);
    });

    test("a remote browser is saved, changed and deleted", async () => {
        const values = { name: "Browser", url: "ws://browser.test" };
        const created = await withList("remoteBrowserList", () => client.exchange("addRemoteBrowser", values, null));
        const id = number(created.reply.id);
        expect(created).toEqual({ reply: { ...saved, id }, list: [{ id, ...values }] });
        const changed = { ...values, name: "Changed" };
        expect(
            (await withList("remoteBrowserList", () => client.exchange("addRemoteBrowser", changed, id))).list
        ).toEqual([{ id, ...changed }]);
        const removed = await withList("remoteBrowserList", () => client.exchange("deleteRemoteBrowser", id));
        expect(removed).toEqual({ reply: deleted, list: [] });
        expect(await client.request("deleteRemoteBrowser", id)).toEqual({ ok: false, msg: "Remote Browser not found" });
        expect(await client.request("addRemoteBrowser", values, id)).toEqual({
            ok: false,
            msg: "Remote browser not found",
        });
    });
});

test("an API key is shown once, stored as a hash, and can be disabled, enabled and deleted", async () => {
    const values = { name: "Key", active: true, expires: "2999-01-01 00:00:00" };
    const created = await withList("apiKeyList", () => client.exchange("addAPIKey", values));
    const keyID = number(created.reply.keyID);
    expect(created.reply).toEqual({
        ok: true,
        msg: "successAdded",
        msgi18n: true,
        key: expect.stringMatching(new RegExp(`^uk${keyID}_[0-9a-f]{40}$`)),
        keyID,
    });
    const listed = { id: keyID, name: "Key", userID: 1, createdDate: sqlDate, expires: values.expires };
    expect(created.list).toEqual([{ ...listed, active: 1, status: "active" }]);
    const hash = string(server.row("SELECT key FROM api_key WHERE id = ?", keyID).key);
    const [, clearKey] = string(created.reply.key).split("_");
    expect(await Bun.password.verify(clearKey, hash)).toBe(true);

    const disabled = await withList("apiKeyList", () => client.exchange("disableAPIKey", keyID), "reply first");
    expect(disabled).toEqual({
        reply: { ok: true, msg: "successDisabled", msgi18n: true },
        list: [{ ...listed, active: 0, status: "inactive" }],
    });
    const enabled = await withList("apiKeyList", () => client.exchange("enableAPIKey", keyID), "reply first");
    expect(enabled).toEqual({
        reply: { ok: true, msg: "successEnabled", msgi18n: true },
        list: [{ ...listed, active: 1, status: "active" }],
    });

    const expired = record(await client.request("addAPIKey", { ...values, expires: "2001-01-01 00:00:00" }));
    const all = await withList("apiKeyList", () => client.exchange("getAPIKeyList"));
    expect(all.reply).toEqual({ ok: true });
    expect(all.list).toMatchObject([{ status: "active" }, { id: expired.keyID, status: "expired" }]);

    const removed = await withList("apiKeyList", () => client.exchange("deleteAPIKey", keyID), "reply first");
    expect(removed.reply).toEqual(deleted);
    expect(removed.list).toMatchObject([{ id: expired.keyID }]);
    expect(server.query("SELECT id FROM api_key")).toEqual([{ id: number(expired.keyID) }]);
});

test("cloudflared reports its state, starts with a stored token, and stops with the password", async () => {
    const tunnel = ["cloudflared_running", "cloudflared_message", "cloudflared_errorMessage"];
    const token = () => server.row("SELECT value FROM setting WHERE key = 'cloudflaredTunnelToken'")?.value;
    const other = await server.connect();
    await other.login();

    // The login is announced to the other sessions of the user, too.
    let mark = await client.settle();
    client.send("cloudflared_join");
    expect(await client.next(mark, "cloudflared_installed")).toEqual([true]);
    await client.next(mark, "cloudflared_token");
    await client.request("getSettings");
    expect(client.since(mark)).toEqual([
        { event: "cloudflared_installed", args: [true] },
        { event: "cloudflared_running", args: [null] },
        { event: "cloudflared_token", args: [null] },
    ]);

    mark = client.mark();
    const otherMark = await other.settle();
    client.send("cloudflared_start", "contract-token");
    await client.next(mark, "cloudflared_errorMessage");
    expect(client.since(mark, ...tunnel)).toEqual([
        { event: "cloudflared_running", args: [true] },
        { event: "cloudflared_message", args: ["Starting cloudflared"] },
        {
            event: "cloudflared_errorMessage",
            args: ["started tunnel --no-autoupdate run with [redacted]\n"],
        },
    ]);
    expect(token()).toBe('"contract-token"');
    expect(server.output()).not.toContain("contract-token");

    expect(await client.request("cloudflared_stop", "wrong-password")).toMatchObject({ ok: false });
    mark = client.mark();
    const unanswered = client.track("cloudflared_stop", credentials.password);
    await client.next(mark, "cloudflared_message", ([message]) => message === "Stopped cloudflared");
    expect(client.since(mark, ...tunnel)).toEqual([
        { event: "cloudflared_running", args: [true] },
        { event: "cloudflared_message", args: ["Stopping cloudflared"] },
        { event: "cloudflared_running", args: [false] },
        { event: "cloudflared_message", args: ["Stopped cloudflared"] },
    ]);
    expect(unanswered).toEqual([]);
    await other.settle();
    expect(other.since(otherMark, ...tunnel)).toEqual([]);

    client.send("cloudflared_removeToken");
    client.send("cloudflared_leave");
    await client.request("getSettings");
    mark = client.mark();
    client.send("cloudflared_start", "");
    await client.request("getSettings");
    expect(client.since(mark, ...tunnel)).toEqual([]);
    expect(token()).toBe('""');
    other.close();
});

test("the server lists games and push examples, and measures and shrinks the database", async () => {
    const games = record(await client.request("getGameList"));
    expect(games.ok).toBe(true);
    const list = games.gameList;
    if (!Array.isArray(list)) {
        throw new TypeError("gameList is not an array");
    }
    expect(list.length).toBeGreaterThan(300);
    expect(list.map((game) => string(record(game).pretty))).toEqual(
        list.map((game) => string(record(game).pretty)).sort()
    );
    expect(list.find((game) => record(game).pretty === "Minecraft")).toMatchSnapshot("a game");

    const examplesDirectory = path.join(projectRoot, "src/server/assets/push-examples");
    const examples = fs.readdirSync(examplesDirectory).filter((name) => name !== ".gitignore");
    expect(examples).toHaveLength(9);
    const listed = record(await client.request("getPushExampleList"));
    expect(listed).toEqual({ ok: true, list: expect.any(Array) });
    expect(listed.list).toHaveLength(examples.length);
    expect(listed.list).toEqual(expect.arrayContaining(examples));
    for (const example of examples) {
        const file = fs.readdirSync(path.join(examplesDirectory, example)).find((name) => name.startsWith("index."));
        expect(await client.request("getPushExample", example)).toEqual({
            ok: true,
            content: fs.readFileSync(path.join(examplesDirectory, example, string(file)), "utf8"),
        });
    }
    for (const unknown of [".gitignore", "typescript-fetch/package.json", "../rdap-dns", "toString", null]) {
        expect(await client.request("getPushExample", unknown)).toEqual({ ok: false, msg: "Unknown push example." });
    }

    // Leaves free pages in the file, so that there is something to shrink.
    const database = new Database(server.databasePath);
    database.run("CREATE TABLE filler AS SELECT zeroblob(1000000) AS content");
    database.run("DROP TABLE filler");
    database.close();
    const size = record(await client.request("getDatabaseSize"));
    expect(size).toEqual({ ok: true, size: fs.statSync(server.databasePath).size });
    expect(server.row("PRAGMA freelist_count")).not.toEqual({ freelist_count: 0 });
    expect(await client.request("shrinkDatabase")).toEqual({ ok: true });
    expect(server.row("PRAGMA freelist_count")).toEqual({ freelist_count: 0 });
});

test.each([
    ["addNotification", "deleteNotification", "notification", { name: "Hook", type: "webhook", isDefault: true }],
    ["addDockerHost", "deleteDockerHost", "docker_host", { name: "Host", dockerType: "tcp", dockerDaemon: "tcp://d" }],
    ["addRemoteBrowser", "deleteRemoteBrowser", "remote_browser", { name: "Browser", url: "ws://browser.test" }],
    ["addProxy", "deleteProxy", "proxy", { protocol: "http", host: "proxy.test", port: 8080 }],
])("%s stores only a form, not another value", async (add, remove, table, values) => {
    const id = number(record(await client.request(add, values, null)).id);
    const stored = server.query(`SELECT * FROM ${table}`);
    for (const form of ["text", "", 5, 0, true, false, null, [], [values]]) {
        for (const target of [id, null]) {
            const reply = await client.request(add, form, target);
            expect([form, target, reply]).toEqual([form, target, { ok: false, msg: expect.any(String) }]);
        }
    }
    expect(server.query(`SELECT * FROM ${table}`)).toEqual(stored);
    expect(await client.request(remove, id)).toEqual(deleted);
});
