import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import { makeRepositories } from "@/../test/repositories";
import { ApiKeys } from "@/server/repositories/api-keys";
import { DockerHosts } from "@/server/repositories/docker-hosts";
import { Notifications } from "@/server/repositories/notifications";
import { Proxies } from "@/server/repositories/proxies";
import { RemoteBrowsers } from "@/server/repositories/remote-browsers";
import { Tags } from "@/server/repositories/tags";
import { Sqlite } from "@/server/services/sqlite";
import { SQLiteStore } from "@/server/sqlite-store";

const owner = 1;
const other = 2;
const host = { name: "Host", dockerType: "tcp", dockerDaemon: "tcp://docker.test:2375" };
const browser = { name: "Browser", url: "ws://browser.test" };
const tag = { name: "Tag", color: "#111111" };
const key = { name: "Key", active: true, expires: null };

let directory: string;
let store: SQLiteStore;
let runtime: ReturnType<typeof makeRepositories>;

const proxy = {
    protocol: "http",
    host: "proxy.test",
    port: 8080,
    auth: true,
    username: "user",
    password: "secret",
    active: true,
    default: false,
};
const notification = { name: "Mail", isDefault: true, config: '{"type":"smtp"}' };
type Services = ApiKeys | DockerHosts | Notifications | Proxies | RemoteBrowsers | Sqlite | Tags;
const run = <A, E>(effect: Effect.Effect<A, E, Services>) => runtime.runPromise(effect);

/** The tag and message of an expected failure, or null. */
const failure = async <A, E extends { _tag: string; message: string }>(effect: Effect.Effect<A, E, Services>) => {
    const result = await run(Effect.result(effect));
    return Result.isFailure(result) ? [result.failure._tag, result.failure.message] : null;
};

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-repositories-"));
    store = new SQLiteStore({ modelMapping: {} });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec(
        `INSERT INTO user (id, username, password, active) VALUES (${owner}, 'owner', 'x', 1), (${other}, 'other', 'x', 1)`
    );
    await store.exec(`INSERT INTO monitor (id, name, user_id) VALUES (1, 'first', ${owner}), (2, 'second', ${owner})`);
    runtime = makeRepositories(store);
});

afterEach(async () => {
    await runtime.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

test("Docker hosts are listed, changed and deleted only for their account", async () => {
    const id = await run(DockerHosts.use(({ add }) => add(host, owner)));
    await store.exec("UPDATE monitor SET docker_host = ? WHERE id = 1", [id]);
    expect(await run(DockerHosts.use(({ list }) => list(other)))).toEqual([]);
    const missing = ["DockerHostNotFound", "docker host not found"];
    expect(await failure(DockerHosts.use(({ change }) => change(id, host, other)))).toEqual(missing);
    expect(await failure(DockerHosts.use((service) => service.delete(id, other)))).toEqual(missing);
    expect(await store.getCell("SELECT docker_host FROM monitor WHERE id = 1")).toBe(id);

    expect(await run(DockerHosts.use(({ change }) => change(id, { ...host, name: "New" }, owner)))).toBe(id);
    expect(await run(DockerHosts.use(({ list }) => list(owner)))).toEqual([
        { ...host, id, userID: owner, name: "New" },
    ]);
    await run(DockerHosts.use((service) => service.delete(id, owner)));
    expect(await run(DockerHosts.use(({ list }) => list(owner)))).toEqual([]);
    expect(await store.getCell("SELECT docker_host FROM monitor WHERE id = 1")).toBeNull();
});

test("remote browsers are listed, changed and deleted only for their account", async () => {
    const id = await run(RemoteBrowsers.use(({ add }) => add(browser, owner)));
    await store.exec("UPDATE monitor SET remote_browser = ? WHERE id = 1", [id]);
    expect(await run(RemoteBrowsers.use(({ list }) => list(other)))).toEqual([]);
    expect(await failure(RemoteBrowsers.use(({ change }) => change(id, browser, other)))).toEqual([
        "RemoteBrowserNotFound",
        "Remote browser not found",
    ]);
    expect(await failure(RemoteBrowsers.use((service) => service.delete(id, other)))).toEqual([
        "RemoteBrowserNotFound",
        "Remote Browser not found",
    ]);
    expect(await store.getCell("SELECT remote_browser FROM monitor WHERE id = 1")).toBe(id);

    expect(await run(RemoteBrowsers.use(({ change }) => change(id, { ...browser, name: "New" }, owner)))).toBe(id);
    expect(await run(RemoteBrowsers.use(({ list }) => list(owner)))).toEqual([{ ...browser, id, name: "New" }]);
    await run(RemoteBrowsers.use((service) => service.delete(id, owner)));
    expect(await run(RemoteBrowsers.use(({ list }) => list(owner)))).toEqual([]);
    expect(await store.getCell("SELECT remote_browser FROM monitor WHERE id = 1")).toBeNull();
});

const storedProxy = { ...proxy, auth: 1, active: 1, default: 0, user_id: owner };
const usedProxies = () => store.getAll("SELECT id, proxy_id FROM monitor ORDER BY id");

test("proxies are listed, changed and deleted only for their account", async () => {
    await store.exec(`INSERT INTO monitor (id, name, user_id) VALUES (3, 'third', ${other})`);
    const id = await run(Proxies.use(({ add }) => add(proxy, true, owner)));
    expect(await run(Proxies.use(({ list }) => list(owner)))).toEqual([
        { ...storedProxy, id, created_date: expect.any(String) },
    ]);
    const used = [
        { id: 1, proxy_id: id },
        { id: 2, proxy_id: id },
        { id: 3, proxy_id: null },
    ];
    expect(await usedProxies()).toEqual(used);
    expect(await run(Proxies.use(({ ofMonitors }) => ofMonitors))).toEqual(used);

    expect(await run(Proxies.use(({ list }) => list(other)))).toEqual([]);
    const missing = ["ProxyNotFound", "proxy not found"];
    expect(await failure(Proxies.use(({ change }) => change(id, proxy, true, other)))).toEqual(missing);
    expect(await failure(Proxies.use((service) => service.delete(id, other)))).toEqual(missing);
    expect(await usedProxies()).toEqual(used);

    await store.exec("UPDATE monitor SET proxy_id = NULL WHERE id = 2");
    const changed = { ...proxy, port: 1, auth: false, username: null, password: null, active: false };
    expect(await run(Proxies.use(({ change }) => change(id, changed, false, owner)))).toBe(id);
    expect(await run(Proxies.use(({ list }) => list(owner)))).toMatchObject([
        { port: 1, auth: 0, username: null, password: null, active: 0 },
    ]);
    expect(await usedProxies()).toEqual([used[0], { id: 2, proxy_id: null }, used[2]]);
    await run(Proxies.use((service) => service.delete(id, owner)));
    expect(await run(Proxies.use(({ list }) => list(owner)))).toEqual([]);
    expect(await usedProxies()).toEqual([1, 2, 3].map((monitor) => ({ id: monitor, proxy_id: null })));
});

const defaults = () => store.getAll('SELECT id, "default" AS chosen FROM proxy ORDER BY id');

test("an account has one default proxy, and a refused save keeps it", async () => {
    const chosen = { ...proxy, default: true };
    await run(Proxies.use(({ add }) => add(chosen, false, other)));
    await run(Proxies.use(({ add }) => add(chosen, false, owner)));
    await run(Proxies.use(({ add }) => add(chosen, false, owner)));
    const before = [
        { id: 1, chosen: 1 },
        { id: 2, chosen: 0 },
        { id: 3, chosen: 1 },
    ];
    expect(await defaults()).toEqual(before);
    expect(await failure(Proxies.use(({ change }) => change(1, chosen, false, owner)))).toEqual([
        "ProxyNotFound",
        "proxy not found",
    ]);
    expect(await defaults()).toEqual(before);
    await run(Proxies.use(({ change }) => change(2, chosen, false, owner)));
    expect(await defaults()).toEqual([before[0], { id: 2, chosen: 1 }, { id: 3, chosen: 0 }]);
});

const links = () => store.getAll("SELECT monitor_id, notification_id FROM monitor_notification ORDER BY monitor_id");

test("notifications are listed, changed and deleted only for their account", async () => {
    await store.exec(`INSERT INTO monitor (id, name, user_id) VALUES (3, 'third', ${other})`);
    const id = await run(Notifications.use(({ add }) => add(notification, false, owner)));
    expect(await run(Notifications.use(({ list }) => list(owner)))).toEqual([
        { id, name: "Mail", config: notification.config, user_id: owner, active: true, is_default: 1, isDefault: true },
    ]);
    expect(await links()).toEqual([]);

    expect(await run(Notifications.use(({ list }) => list(other)))).toEqual([]);
    const missing = ["NotificationNotFound", "notification not found"];
    const changed = { name: "New", isDefault: false, config: "{}" };
    expect(await failure(Notifications.use(({ change }) => change(id, changed, true, other)))).toEqual(missing);
    expect(await failure(Notifications.use((service) => service.delete(id, other)))).toEqual(missing);
    expect(await links()).toEqual([]);

    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (2, ?)", [id]);
    expect(await run(Notifications.use(({ change }) => change(id, changed, true, owner)))).toBe(id);
    expect(await run(Notifications.use(({ list }) => list(owner)))).toMatchObject([
        { ...changed, active: true, is_default: 0 },
    ]);
    // The monitor that has it already does not get it twice.
    expect(await links()).toEqual([1, 2].map((monitor) => ({ monitor_id: monitor, notification_id: id })));
    const second = await run(Notifications.use(({ add }) => add(notification, true, owner)));
    expect(await links()).toHaveLength(4);
    await run(Notifications.use((service) => service.delete(id, owner)));
    expect(await links()).toEqual([1, 2].map((monitor) => ({ monitor_id: monitor, notification_id: second })));
});

const statusesAt = (time: string) =>
    run(
        Effect.gen(function* () {
            yield* TestClock.setTime(Date.parse(time));
            const list = yield* ApiKeys.use((service) => service.list(owner));
            return list.map(({ status }) => status);
        }).pipe(Effect.provide(TestClock.layer()))
    );

describe("API keys", () => {
    test("are listed without their hash, and changed and deleted only for their account", async () => {
        const id = await run(ApiKeys.use(({ add }) => add(key, "hash", owner)));
        const [listed] = await run(ApiKeys.use(({ list }) => list(owner)));
        expect(Object.keys(listed).sort()).toEqual(
            ["active", "createdDate", "expires", "id", "name", "status", "userID"].sort()
        );
        expect(await store.getCell("SELECT key FROM api_key")).toBe("hash");
        const missing = ["ApiKeyNotFound", "You do not own this API key."];
        expect(await failure(ApiKeys.use(({ setActive }) => setActive(id, false, other)))).toEqual(missing);
        expect(await failure(ApiKeys.use((service) => service.delete(id, other)))).toEqual(missing);
        expect(await run(ApiKeys.use(({ list }) => list(owner)))).toMatchObject([{ id, active: 1, status: "active" }]);

        await run(ApiKeys.use(({ setActive }) => setActive(id, false, owner)));
        expect(await run(ApiKeys.use(({ list }) => list(owner)))).toMatchObject([{ active: 0, status: "inactive" }]);
        await run(ApiKeys.use(({ setActive }) => setActive(id, true, owner)));
        expect(await run(ApiKeys.use(({ list }) => list(owner)))).toMatchObject([{ active: 1, status: "active" }]);
        await run(ApiKeys.use((service) => service.delete(id, owner)));
        expect(await run(ApiKeys.use(({ list }) => list(owner)))).toEqual([]);
    });

    test("expire at their date, and never if nobody can read it", async () => {
        const expiries = ["2026-06-01T12:00:00Z", null, "not a date", new Uint8Array([110, 111]), 5];
        for (const expires of expiries) {
            await run(ApiKeys.use(({ add }) => add({ ...key, expires }, "hash", owner)));
        }
        expect(await statusesAt("2026-06-01T12:00:00Z")).toEqual(["active", "active", "active", "active", "expired"]);
        expect(await statusesAt("2026-06-01T12:00:01Z")).toEqual(["expired", "active", "active", "active", "expired"]);
    });
});

const uses = () => store.getAll("SELECT tag_id, monitor_id, value FROM monitor_tag ORDER BY id");

test("tags are changed for all accounts, and their use by a monitor by value", async () => {
    const added = await run(Tags.use(({ add }) => add(tag)));
    const { id: tagID } = added;
    expect(added).toEqual({ ...tag, id: tagID });
    expect(await run(Tags.use(({ change }) => change(tagID, { ...tag, name: "New" })))).toEqual({
        ...tag,
        id: tagID,
        name: "New",
    });
    expect(await run(Tags.use(({ list }) => list))).toEqual([{ ...tag, id: tagID, name: "New" }]);

    for (const value of ["one", null]) {
        await run(Tags.use(({ addToMonitor }) => addToMonitor({ tagID, monitorID: 1, value })));
    }
    const unused = ["MonitorTagNotFound", "The monitor does not have this tag."];
    const elsewhere = { tagID, monitorID: 2, value: "one" };
    expect(await failure(Tags.use(({ changeOnMonitor }) => changeOnMonitor(elsewhere)))).toEqual(unused);
    expect(await failure(Tags.use(({ deleteFromMonitor }) => deleteFromMonitor(elsewhere)))).toEqual(unused);
    await run(Tags.use(({ deleteFromMonitor }) => deleteFromMonitor({ tagID, monitorID: 1, value: null })));
    expect(await uses()).toEqual([{ tag_id: tagID, monitor_id: 1, value: "one" }]);
    await run(Tags.use(({ changeOnMonitor }) => changeOnMonitor({ tagID, monitorID: 1, value: "two" })));
    expect(await uses()).toEqual([{ tag_id: tagID, monitor_id: 1, value: "two" }]);

    await run(Tags.use((service) => service.delete(tagID)));
    expect(await uses()).toEqual([]);
    for (const refused of [
        await failure(Tags.use((service) => service.delete(tagID))),
        await failure(Tags.use(({ change }) => change(tagID, tag))),
        await failure(Tags.use(({ change }) => change(undefined, tag))),
    ]) {
        expect(refused).toEqual(["TagNotFound", "tagNotFound"]);
    }
});

test("the tag of a monitor changes also if the ID of its row is too large for JavaScript", async () => {
    await run(Tags.use(({ add }) => add(tag)));
    await store.exec("INSERT INTO monitor_tag (id, tag_id, monitor_id, value) VALUES (9007199254740993, 1, 1, 'old')");
    const use = { tagID: 1, monitorID: 1, value: "new" };
    await run(Tags.use(({ changeOnMonitor }) => changeOnMonitor(use)));
    expect(await uses()).toEqual([{ tag_id: 1, monitor_id: 1, value: "new" }]);
    await run(Tags.use(({ deleteFromMonitor }) => deleteFromMonitor(use)));
    expect(await uses()).toEqual([]);
});

const monitorTag = { tagID: 1, monitorID: 1, value: "x" };
const writes: Array<[string, string, Effect.Effect<unknown, { _tag: string; message: string }, Services>]> = [
    ["docker_host", "add", DockerHosts.use(({ add }) => add(host, owner))],
    ["docker_host", "change", DockerHosts.use(({ change }) => change(1, host, owner))],
    ["docker_host", "delete", DockerHosts.use((service) => service.delete(1, owner))],
    ["remote_browser", "add", RemoteBrowsers.use(({ add }) => add(browser, owner))],
    ["remote_browser", "change", RemoteBrowsers.use(({ change }) => change(1, browser, owner))],
    ["remote_browser", "delete", RemoteBrowsers.use((service) => service.delete(1, owner))],
    ["api_key", "add", ApiKeys.use(({ add }) => add(key, "hash", owner))],
    ["api_key", "setActive", ApiKeys.use(({ setActive }) => setActive(1, true, owner))],
    ["api_key", "delete", ApiKeys.use((service) => service.delete(1, owner))],
    ["tag", "add", Tags.use(({ add }) => add(tag))],
    ["tag", "change", Tags.use(({ change }) => change(1, tag))],
    ["tag", "delete", Tags.use((service) => service.delete(1))],
    ["proxy", "add", Proxies.use(({ add }) => add(proxy, false, owner))],
    ["proxy", "change", Proxies.use(({ change }) => change(1, proxy, false, owner))],
    ["proxy", "delete", Proxies.use((service) => service.delete(1, owner))],
    ["notification", "add", Notifications.use(({ add }) => add(notification, false, owner))],
    ["notification", "change", Notifications.use(({ change }) => change(1, notification, false, owner))],
    ["notification", "delete", Notifications.use((service) => service.delete(1, owner))],
    ["monitor_tag", "addToMonitor", Tags.use(({ addToMonitor }) => addToMonitor(monitorTag))],
    ["monitor_tag", "changeOnMonitor", Tags.use(({ changeOnMonitor }) => changeOnMonitor(monitorTag))],
    ["monitor_tag", "deleteFromMonitor", Tags.use(({ deleteFromMonitor }) => deleteFromMonitor(monitorTag))],
];

test.each(writes)("without the table %s, %s reports that and not a missing row", async (table, _, write) => {
    await store.exec("PRAGMA foreign_keys = OFF");
    await store.exec(`DROP TABLE ${table}`);
    expect(await failure(write)).toEqual([
        "SqliteError",
        expect.stringMatching(new RegExp(`^no such table: (main\\.)?${table}$`)),
    ]);
});

interface Table {
    table: string;
    add: Effect.Effect<unknown, { _tag: string; message: string }, Services>;
    change: Effect.Effect<unknown, { _tag: string; message: string }, Services>;
    list: Effect.Effect<ReadonlyArray<{ id: number }>, { _tag: string; message: string }, Services>;
    /** Stores a row that the application would not write. */
    odd: string;
    listedOdd: object;
}

const tables: Array<Table> = [
    {
        table: "docker_host",
        add: DockerHosts.use(({ add }) => add(host, owner)),
        change: DockerHosts.use(({ change }) => change(1, host, owner)),
        list: DockerHosts.use(({ list }) => list(owner)),
        odd: "INSERT INTO docker_host (id, user_id, docker_type, name) VALUES (7, 1, 5, x'00')",
        listedOdd: { dockerDaemon: null, dockerType: "5", name: new Uint8Array([0]) },
    },
    {
        table: "remote_browser",
        add: RemoteBrowsers.use(({ add }) => add(browser, owner)),
        change: RemoteBrowsers.use(({ change }) => change(1, browser, owner)),
        list: RemoteBrowsers.use(({ list }) => list(owner)),
        odd: "INSERT INTO remote_browser (id, user_id, name, url) VALUES (7, 1, '', x'00')",
        listedOdd: { name: "", url: new Uint8Array([0]) },
    },
    {
        table: "api_key",
        add: ApiKeys.use(({ add }) => add(key, "hash", owner)),
        change: ApiKeys.use(({ setActive }) => setActive(1, true, owner)),
        list: ApiKeys.use(({ list }) => list(owner)),
        odd: "INSERT INTO api_key (id, user_id, key, name, active, created_date) VALUES (7, 1, '', x'00', 'yes', 'x')",
        listedOdd: { active: "yes", createdDate: "x", name: new Uint8Array([0]), status: "active" },
    },
    {
        table: "tag",
        add: Tags.use(({ add }) => add(tag)),
        change: Tags.use(({ change }) => change(1, tag)),
        list: Tags.use(({ list }) => list),
        odd: "INSERT INTO tag (id, name, color) VALUES (7, '', x'00')",
        listedOdd: { name: "", color: new Uint8Array([0]) },
    },
    {
        table: "proxy",
        add: Proxies.use(({ add }) => add(proxy, false, owner)),
        change: Proxies.use(({ change }) => change(1, proxy, false, owner)),
        list: Proxies.use(({ list }) => list(owner)),
        odd: "INSERT INTO proxy (id, user_id, protocol, host, port, auth) VALUES (7, 1, '', x'00', 'x', 5)",
        listedOdd: { protocol: "", host: new Uint8Array([0]), port: "x", auth: 5 },
    },
    {
        table: "notification",
        add: Notifications.use(({ add }) => add(notification, false, owner)),
        change: Notifications.use(({ change }) => change(1, notification, false, owner)),
        list: Notifications.use(({ list }) => list(owner)),
        odd: "INSERT INTO notification (id, user_id, name, config, active) VALUES (7, 1, x'00', 'not JSON', 'yes')",
        listedOdd: { name: new Uint8Array([0]), config: "not JSON", active: false, isDefault: false },
    },
];

describe.each(tables)("the table $table", ({ table, add, change, list, odd, listedOdd }) => {
    test("keeps the columns of another program to itself, and their values survive a change", async () => {
        await store.exec(`ALTER TABLE ${table} ADD COLUMN extra TEXT DEFAULT 'kept'`);
        await run(add);
        await run(change);
        const [listed, ...others] = await run(list);
        expect(others).toEqual([]);
        expect(listed).not.toHaveProperty("extra");
        expect(await store.getCell(`SELECT extra FROM ${table}`)).toBe("kept");
    });

    test("lists odd values as they are, and leaves out only a row without a readable ID", async () => {
        await run(add);
        await store.exec(odd);
        await store.exec(odd.replace("(7,", "(9007199254740993,"));
        await store.exec(odd.replace("(7,", "(8,"));
        const rows = await run(list);
        expect(rows.map(({ id }) => id)).toEqual([1, 7, 8]);
        expect(rows[1]).toMatchObject(listedOdd);
    });

    test("reports a write that the database refuses", async () => {
        await store.exec(
            `CREATE TRIGGER refused BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`
        );
        expect(await failure(add)).toEqual(["SqliteError", expect.stringContaining("injected failure")]);
        expect(await run(list)).toEqual([]);
    });

    test("takes part in the transaction of its caller", async () => {
        const seen: Array<number> = [];
        const both = (last: Effect.Effect<unknown, { _tag: string; message: string }, Services>) =>
            Sqlite.use((sqlite) =>
                sqlite.transaction(
                    Effect.gen(function* () {
                        yield* add;
                        const rows = yield* list;
                        yield* sqlite.afterCommit(() => seen.push(rows.length));
                        yield* last;
                    })
                )
            );
        const missing = DockerHosts.use(({ change: edit }) => edit(99, host, owner));
        expect(await failure(both(missing))).toEqual(["DockerHostNotFound", "docker host not found"]);
        expect(await run(list)).toEqual([]);
        expect(seen).toEqual([]);

        await run(both(Effect.void));
        expect(await run(list)).toHaveLength(1);
        expect(seen).toEqual([1]);
    });
});
