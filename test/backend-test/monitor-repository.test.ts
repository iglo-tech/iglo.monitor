import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Option from "effect/Option";
import { makeRepositories } from "@/../test/repositories";
import type { MonitorValues } from "@/server/monitor-record";
import { MonitorRepository } from "@/server/repositories/monitors";
import type { MonitorReferences } from "@/server/repositories/monitors";
import { SQLiteStore } from "@/server/sqlite-store";

const owner = 1;
const other = 2;
const [top, middle, leaf] = [1, 2, 3];
const [mail, chat, foreign, deleted] = [1, 2, 3, 99];

let directory: string;
let store: SQLiteStore;
let runtime: ReturnType<typeof makeRepositories>;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-monitor-repository-"));
    store = new SQLiteStore({ modelMapping: {} });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec(
        `INSERT INTO user (id, username, password) VALUES (${owner}, 'owner', 'x'), (${other}, 'other', 'x')`
    );
    await store.exec(
        `INSERT INTO monitor (id, name, type, user_id, parent) VALUES (${top}, 'top', 'group', ${owner}, NULL),
         (${middle}, 'middle', 'group', ${owner}, ${top}), (${leaf}, 'leaf', 'manual', ${owner}, ${middle})`
    );
    await store.exec(
        `INSERT INTO notification (id, name, user_id) VALUES (${mail}, 'mail', ${owner}), (${chat}, 'chat', ${owner}),
         (${foreign}, 'foreign', ${other})`
    );
    runtime = makeRepositories(store);
});

afterEach(async () => {
    await runtime.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const row = async (id: number) => (await store.getRow("SELECT * FROM monitor WHERE id = ?", [id])) ?? {};
const links = () => store.getAll("SELECT id, monitor_id, notification_id FROM monitor_notification ORDER BY id");

/** The monitor as an edit reads it. */
const find = async (id: number) =>
    Option.getOrThrow(await runtime.runPromise(MonitorRepository.use((monitors) => monitors.find(id, owner))));

async function edit(id: number, change: MonitorValues, references: MonitorReferences = {}) {
    const previous = await find(id);
    const edited = { id, monitor: { ...previous, ...change }, previous, sent: change };
    await runtime.runPromise(MonitorRepository.use((monitors) => monitors.edit(edited, references, owner)));
}

const add = (monitor: MonitorValues, references: MonitorReferences = {}) =>
    runtime.runPromise(MonitorRepository.use((monitors) => monitors.add(monitor, references, owner)));

/** The message of the refusal, or null if there was none. */
const refusal = (request: Promise<unknown>) =>
    request.then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : error)
    );

test("a new monitor is stored with one link for each notification", async () => {
    const notificationIDList = { [mail]: true, [`0${mail}`]: true, [chat]: false };
    const id = await add({ name: "new", type: "http", user_id: owner, retry_interval: 30 }, { notificationIDList });
    expect(await row(id)).toMatchObject({ name: "new", retry_interval: 30 });
    expect(await links()).toEqual([{ id: 1, monitor_id: id, notification_id: mail }]);
});

test("an edit keeps what somebody else changed meanwhile, also in a column that the application does not know", async () => {
    await store.exec("ALTER TABLE monitor ADD COLUMN customNote TEXT DEFAULT 'first'");
    const previous = await row(leaf);
    const read = await find(leaf);
    await store.exec("UPDATE monitor SET customNote = 'second', description = 'theirs' WHERE id = ?", [leaf]);
    const sent = { name: "mine" };
    const edited = { id: leaf, monitor: { ...read, ...sent }, previous: read, sent };
    await runtime.runPromise(MonitorRepository.use((monitors) => monitors.edit(edited, {}, owner)));
    expect(await row(leaf)).toEqual({ ...previous, name: "mine", customNote: "second", description: "theirs" });
});

test("an edit stores a sent value although somebody else changed it meanwhile", async () => {
    const previous = await find(leaf);
    await store.exec("UPDATE monitor SET description = 'theirs' WHERE id = ?", [leaf]);
    const sent = { description: previous.description };
    const edited = { id: leaf, monitor: previous, previous, sent };
    await runtime.runPromise(MonitorRepository.use((monitors) => monitors.edit(edited, {}, owner)));
    expect(await row(leaf)).toMatchObject({ description: null });
});

test("a name that is no column is refused and nothing is stored", async () => {
    const before = await store.getAll("SELECT * FROM monitor");
    const probe = { name: "new", schemaProbe: 1 };
    expect(await refusal(add(probe))).toBe("Refusing to store unknown column monitor.schemaProbe");
    expect(await refusal(edit(leaf, probe))).toBe("Refusing to store unknown column monitor.schemaProbe");
    expect(await store.getAll("SELECT * FROM monitor")).toEqual(before);
});

test("a group cannot get into itself or into a group below it", async () => {
    for (const parent of [top, middle, String(middle), 999]) {
        expect(await refusal(edit(top, { parent }, { parent }))).toBe("Invalid Monitor Group");
    }
    expect(await row(top)).toMatchObject({ parent: null });
    await edit(leaf, { parent: top }, { parent: top });
    expect(await row(leaf)).toMatchObject({ parent: top });
});

test("only a group that becomes another type releases its monitors", async () => {
    await edit(middle, { name: "renamed" });
    expect(await row(leaf)).toMatchObject({ parent: middle });
    await edit(middle, { type: "manual" });
    expect(await row(leaf)).toMatchObject({ parent: null });
    expect(await row(middle)).toMatchObject({ parent: top });
});

test("a link that stays keeps its ID, and a repeated one goes", async () => {
    await store.exec(
        `INSERT INTO monitor_notification (id, monitor_id, notification_id)
         VALUES (5, ${leaf}, ${mail}), (6, ${leaf}, ${mail}), (7, ${top}, ${mail})`
    );
    await edit(leaf, {}, { notificationIDList: { [mail]: true, [chat]: true } });
    expect(await links()).toEqual([
        { id: 5, monitor_id: leaf, notification_id: mail },
        { id: 7, monitor_id: top, notification_id: mail },
        { id: 8, monitor_id: leaf, notification_id: chat },
    ]);
    await edit(leaf, { name: "renamed" });
    expect(await links()).toHaveLength(3);
    await edit(leaf, {}, { notificationIDList: null });
    expect(await links()).toEqual([{ id: 7, monitor_id: top, notification_id: mail }]);
});

test("a notification of another account is refused, and a deleted one only if it was not linked before", async () => {
    expect(await refusal(edit(leaf, { name: "x" }, { notificationIDList: { [foreign]: true } }))).toBe(
        "notificationNotFound"
    );
    await store.exec("PRAGMA foreign_keys = OFF");
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, ?)", [leaf, deleted]);
    expect(await refusal(edit(top, { name: "x" }, { notificationIDList: { [deleted]: true } }))).toBe(
        "notificationNotFound"
    );
    await edit(leaf, { name: "kept" }, { notificationIDList: { [deleted]: true } });
    expect(await row(leaf)).toMatchObject({ name: "kept" });
    expect(await links()).toHaveLength(1);
});
