import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { unusedDataPaths } from "@/../test/app-config";
import { apiKeySocketHandler } from "@/server/socket-handlers/api-key-socket-handler";
import { dockerSocketHandler } from "@/server/socket-handlers/docker-socket-handler";
import { proxySocketHandler } from "@/server/socket-handlers/proxy-socket-handler";
import { remoteBrowserSocketHandler } from "@/server/socket-handlers/remote-browser-socket-handler";
import { SQLiteStore } from "@/server/sqlite-store";
import { accounts, createSocketHandlers, interruptions } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

const { admin, other } = accounts;
const id = 1;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
/** Another client of each account, which gets the updates of that account. */
let adminTab: Client;
let otherTab: Client;

const updates = ({ received }: Client, list: string) =>
    received.filter((message) => message.includes(`"${list}"`)).length;

/** Each runs `act` once, right after a handler has written its change to the database. */
const writes = {
    save: (act: () => Promise<object>) =>
        spyOn(handlers.store, "saveModel").mockImplementationOnce(async (model) => {
            const saved = Number(await SQLiteStore.prototype.saveModel.call(handlers.store, model));
            await act();
            return saved;
        }),
    remove: (act: () => Promise<object>) =>
        spyOn(handlers.store, "deleteModel").mockImplementationOnce(async (model) => {
            await SQLiteStore.prototype.deleteModel.call(handlers.store, model);
            await act();
        }),
    /** The statement that saves or deletes the row itself, not its use by monitors. */
    statement: (act: () => Promise<object>) => {
        const { store } = handlers;
        const { exec } = SQLiteStore.prototype;
        const transact: SQLiteStore["transact"] = store.transact.bind(store);
        let isWritten = false;
        const actAfter = async (sql: string) => {
            if (!isWritten && /^(INSERT INTO|DELETE FROM|UPDATE api_key)/.test(sql)) {
                isWritten = true;
                await act();
            }
        };
        const spies = [
            spyOn(store, "exec").mockImplementation(async (sql, params) => {
                await exec.call(store, sql, params);
                await actAfter(sql);
            }),
            spyOn(store, "transact").mockImplementation(async (body, signal) => {
                const statements: Array<string> = [];
                const outcome = await transact(
                    (transaction) =>
                        body({
                            ...transaction,
                            query: (sql, params) => {
                                statements.push(sql);
                                return transaction.query(sql, params);
                            },
                        }),
                    signal
                );
                for (const sql of statements) {
                    await actAfter(sql);
                }
                return outcome;
            }),
        ];
        return { mockRestore: () => spies.forEach((spy) => spy.mockRestore()) };
    },
    settings: (act: () => Promise<object>) => {
        const { settings } = handlers;
        const setSettings: typeof settings.setSettings = settings.setSettings.bind(settings);
        return spyOn(settings, "setSettings").mockImplementationOnce(async (type, data) => {
            await setSettings(type, data);
            await act();
        });
    },
};

const proxy = { protocol: "http", host: "127.0.0.1", port: 8080, auth: false, active: true, default: false };
const dockerHost = { name: "docker", dockerType: "tcp", dockerDaemon: "http://127.0.0.1:1" };
const remoteBrowser = { name: "browser", url: "ws://127.0.0.1:1" };

const events: Array<[string, string, keyof typeof writes, Array<unknown>]> = [
    ["addProxy", "proxyList", "save", [proxy, null]],
    ["deleteProxy", "proxyList", "remove", [id]],
    ["addDockerHost", "dockerHostList", "statement", [dockerHost, null]],
    ["deleteDockerHost", "dockerHostList", "statement", [id]],
    ["addRemoteBrowser", "remoteBrowserList", "statement", [remoteBrowser, null]],
    ["deleteRemoteBrowser", "remoteBrowserList", "statement", [id]],
    ["addNotification", "notificationList", "save", [{ name: "mail", type: "smtp" }, null]],
    ["deleteNotification", "notificationList", "remove", [id]],
    ["deleteAPIKey", "apiKeyList", "statement", [id]],
    ["disableAPIKey", "apiKeyList", "statement", [id]],
    ["enableAPIKey", "apiKeyList", "statement", [id]],
    ["setSettings", "maintenanceList", "settings", [{ disableAuth: false }, ""]],
];

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { store, repositories, server, realtime } = handlers;
    for (const sql of [
        "INSERT INTO proxy (id, user_id, protocol, host, port, auth) VALUES (?, ?, 'http', '127.0.0.1', 8080, 0)",
        "INSERT INTO docker_host (id, user_id, name, docker_type, docker_daemon) VALUES (?, ?, 'docker', 'tcp', '')",
        "INSERT INTO remote_browser (id, user_id, name, url) VALUES (?, ?, 'browser', 'ws://127.0.0.1:1')",
        "INSERT INTO notification (id, user_id, name, config) VALUES (?, ?, 'mail', '{}')",
        "INSERT INTO api_key (id, user_id, name, key, active) VALUES (?, ?, 'key', 'hash', 1)",
    ]) {
        await store.exec(sql, [id, admin.id]);
    }

    client = await handlers.connect();
    adminTab = await handlers.connect();
    otherTab = await handlers.connect();
    for (const [tab, account] of [
        [client, admin],
        [adminTab, admin],
        [otherTab, other],
    ] as const) {
        expect(await tab.loginAs(account)).toEqual({ ok: true });
    }
    proxySocketHandler(client.socket, store, realtime, server);
    dockerSocketHandler(client.socket, repositories, realtime, unusedDataPaths.dockerTlsDir);
    remoteBrowserSocketHandler(client.socket, repositories, realtime, server);
    apiKeySocketHandler(client.socket, repositories, realtime);
});

afterEach(() => handlers.dispose());

test.each(["deleteAPIKey", "disableAPIKey", "enableAPIKey"])(
    "%s refuses a key of another account and corrects the list",
    async (event) => {
        const { store } = handlers;
        await store.exec("INSERT INTO api_key (id, user_id, name, key, active) VALUES (2, ?, 'key', 'hash', 1)", [
            other.id,
        ]);
        const stored = await store.getAll("SELECT * FROM api_key");
        const before = { admin: updates(adminTab, "apiKeyList"), other: updates(otherTab, "apiKeyList") };
        for (const key of [2, 999]) {
            expect(await client.request(event, key)).toEqual({ ok: false, msg: "You do not own this API key." });
        }
        expect(await store.getAll("SELECT * FROM api_key")).toEqual(stored);
        expect(updates(adminTab, "apiKeyList")).toBe(before.admin + 2);
        expect(updates(otherTab, "apiKeyList")).toBe(before.other);
    }
);

test("saving the settings sends no server information to a client that logged out", async () => {
    const spy = writes.settings(async () => {
        const reply = await client.request("logout");
        client.received.length = 0;
        return reply;
    });
    try {
        expect(await client.request("setSettings", { disableAuth: false }, "")).toMatchObject({ ok: true });
    } finally {
        spy.mockRestore();
    }
    expect(updates(client, "info")).toBe(0);
});

describe.each(interruptions)("after %s", (_name, interrupt) => {
    /** Sends an event whose login changes after the write, and counts the lists that each account gets for it. */
    async function send(event: string, list: string, write: keyof typeof writes, args: Array<unknown>) {
        const counts = { admin: 0, other: 0 };
        const spy = writes[write](async () => {
            const result = await interrupt(client);
            counts.admin -= updates(adminTab, list);
            counts.other -= updates(otherTab, list);
            return result;
        });
        try {
            const reply = await client.request(event, ...args);
            counts.admin += updates(adminTab, list);
            counts.other += updates(otherTab, list);
            return { reply, counts };
        } finally {
            spy.mockRestore();
        }
    }

    test.each(events)("%s sends the %s to the account that made the change", async (event, list, write, args) => {
        const { reply, counts } = await send(event, list, write, args);
        expect(reply).toMatchObject({ ok: true });
        expect(counts).toEqual({ admin: 1, other: 0 });
    });

    test("applying a proxy to all monitors sends the monitors to the account that made the change", async () => {
        const args = [{ ...proxy, applyExisting: true }, null];
        const { reply, counts } = await send("addProxy", "monitorList", "save", args);
        expect(reply).toMatchObject({ ok: true });
        expect(counts).toEqual({ admin: 1, other: 0 });
    });

    test("addAPIKey does not send the key", async () => {
        const key = { name: "key", active: true, expires: null };
        const { reply, counts } = await send("addAPIKey", "apiKeyList", "statement", [key]);
        expect(reply).toEqual({ ok: false, msg: "You are not logged in." });
        expect(counts).toEqual({ admin: 1, other: 0 });
    });
});
