import { afterEach, beforeEach, expect, test } from "bun:test";
import os from "node:os";
import {
    accounts,
    createSocketHandlers,
    withFakeMonitorLifecycle,
} from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { monitorBooleanColumns, monitorPropertyColumns } from "@/db/schema/column-metadata";
import { expectedMonitorColumns } from "@/db/schema/expected-schema";
import type Monitor from "@/server/model/monitor";
import { EDITABLE_FIELDS } from "@/server/monitor-fields";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";
import type { SQLiteModel } from "@/server/sqlite-model";
import type { SQLiteStore } from "@/server/sqlite-store";

/** What a save stores or refuses, and which numbers a check uses, whatever a client sends or the database holds. */

type Value = string | number | boolean | Uint8Array | null;
type Row = Record<string, Value | undefined>;
type StoredRow = Awaited<ReturnType<SQLiteStore["getAll"]>>[number];

const TYPES = ["http", "ping", "real-browser", "oracledb", "mongodb"];
/** The fields with a check of their own. */
const usual = {
    interval: 60,
    retryInterval: 30,
    maxretries: 2,
    timeout: 20,
    maxredirects: 5,
    responseMaxLength: 2048,
    port: 443,
    headers: "{}",
    packetSize: 64,
    ping_count: 3,
    ping_per_request_timeout: 4,
    screenshot_delay: 100,
    databaseQuery: "{}",
};
const usualRow = {
    interval: 60,
    retry_interval: 30,
    maxretries: 2,
    timeout: 20,
    maxredirects: 5,
    response_max_length: 2048,
    port: 443,
    packet_size: 64,
    ping_count: 3,
    ping_per_request_timeout: 4,
    screenshot_delay: 100,
};
const SENT: ReadonlyArray<Exclude<Value, Uint8Array>> = [
    null,
    "",
    "  ",
    "text",
    " 7 ",
    "0",
    "1e1",
    true,
    -1,
    0,
    0.1,
    1,
    1.5,
    7,
    24_000,
    30_000,
    48_000,
    65_536,
    1_048_577,
    2_073_601,
    1e17,
];
const STORED: ReadonlyArray<Exclude<Value, boolean>> = [
    null,
    "",
    "text",
    "7",
    0,
    0.5,
    1,
    101,
    1e10,
    '{"a":',
    new Uint8Array([7]),
];
/** They name other rows, or belong to the test itself. */
const FIXED = new Set<string>(["id", "name", "user_id", "parent", "docker_host", "proxy_id", "remote_browser"]);

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
/** Every start or restart of a monitor. */
let runs: Array<number>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { store, repositories, server, settings } = handlers;
    await store.exec("PRAGMA synchronous = OFF");
    client = await handlers.connect();
    await client.loginAs(accounts.admin);
    runs = [];
    const runtime = withFakeMonitorLifecycle(store, repositories, async (_userID, monitorID) => {
        runs.push(monitorID);
    });
    monitorSocketHandler(client.socket, store, runtime, server, settings, os.tmpdir());
});

afterEach(() => handlers.dispose());

const show = (value: unknown) =>
    ArrayBuffer.isView(value) ? `bytes ${Buffer.from(value.buffer).join(" ")}` : (JSON.stringify(value) ?? "nothing");

const isMonitor = (model: SQLiteModel | null): model is Monitor => model !== null && "normalizeRuntimeConfig" in model;

const newestID = async () => Number(await handlers.store.getCell("SELECT MAX(id) FROM monitor"));

async function insert(row: Row) {
    const all = { ...usualRow, name: "monitor", user_id: accounts.admin.id, ...row };
    const columns = Object.keys(all);
    await handlers.store.exec(
        `INSERT INTO monitor (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
        Object.values(all)
    );
    return await newestID();
}

async function readRow(id: number) {
    return (await handlers.store.getRow("SELECT * FROM monitor WHERE id = ?", [id])) ?? {};
}

const difference = (row: StoredRow, before: StoredRow) => {
    const values = new Map(Object.entries(row));
    return Object.entries(before)
        .filter(
            ([column, value]) => !["id", "created_date"].includes(column) && show(values.get(column)) !== show(value)
        )
        .map(([column]) => `${column}=${show(values.get(column))}`)
        .join(", ");
};
test.each(TYPES)("what a client sends for a monitor of the type %s", async (type) => {
    const payload = { type, name: "monitor", url: "https://example.com", accepted_statuscodes: ["200-299"], ...usual };
    const first = await client.request("add", payload);
    expect(first).toMatchObject({ ok: true });
    const added = await readRow(1);
    const results: Record<string, string> = {};
    for (const field of Object.keys(usual)) {
        const without = await client.request("add", { ...payload, [field]: undefined });
        const newest = await newestID();
        results[`${field} left out`] = without.ok ? difference(await readRow(newest), added) : String(without.msg);
        for (const value of SENT) {
            const reply = await client.request("add", { ...payload, [field]: value });
            const id = await newestID();
            const outcome = reply.ok ? `stored ${difference(await readRow(id), added)}` : String(reply.msg);
            results[`${field} = ${show(value)}`] = outcome;

            const edit = await client.request("editMonitor", { id: 1, [field]: value });
            const edited = edit.ok ? `stored ${difference(await readRow(1), added)}` : String(edit.msg);
            expect(edited).toBe(outcome);
            expect(await client.request("editMonitor", { id: 1, ...payload })).toMatchObject({ ok: true });
        }
    }
    expect(results).toMatchSnapshot();
});

test.each(STORED.map((value) => [show(value), value] as const))(
    "a stored %s in any column when only the name is edited",
    async (_name, value) => {
        const results: Record<string, string> = {};
        for (const column of expectedMonitorColumns.filter((name) => !FIXED.has(name))) {
            let id: number;
            try {
                id = await insert({ [column]: value });
            } catch {
                results[column] = "refused by the database";
                continue;
            }
            const before = await readRow(id);
            const reply = await client.request("editMonitor", { id, name: "renamed" });
            const outcome = reply.ok ? `stored ${difference(await readRow(id), before)}` : String(reply.msg);
            if (outcome !== 'stored name="renamed"') {
                results[column] = outcome;
            }
        }
        expect(results).toMatchSnapshot();
    }
);

test.each(TYPES)("a check of the type %s gets numbers in range from any stored value", async (type) => {
    const results: Record<string, string> = {};
    for (const column of Object.keys(usualRow)) {
        for (const value of STORED) {
            let id: number;
            try {
                id = await insert({ type, [column]: value });
            } catch {
                continue;
            }
            const monitor = await handlers.store.load("monitor", id);
            if (!isMonitor(monitor)) {
                throw new Error("The model of a monitor is missing");
            }
            const before = monitor.export();
            monitor.normalizeRuntimeConfig();
            results[`${column} = ${show(value)}`] = difference(monitor.export(), before);
        }
    }
    expect(results).toMatchSnapshot();
});

const switches = [...monitorBooleanColumns].map((column) => {
    const [property = column] = Object.entries(monitorPropertyColumns).find(([, name]) => name === column) ?? [];
    return { column, field: EDITABLE_FIELDS.includes(property) ? property : column };
});
const http = { type: "http", name: "monitor", url: "https://example.com", accepted_statuscodes: ["200-299"], ...usual };

test("a switch that is cleared is stored as off", async () => {
    expect(switches.filter(({ field }) => !EDITABLE_FIELDS.includes(field))).toEqual([]);
    for (const { field, column } of switches) {
        for (const [sent, stored] of [
            [null, 0],
            [true, 1],
            [0, 0],
        ]) {
            expect(await client.request("add", { ...http, [field]: sent })).toMatchObject({ ok: true });
            expect([field, sent, (await readRow(await newestID()))[column]]).toEqual([field, sent, stored]);
            const id = await insert({ [column]: 1 - Number(stored) });
            expect(await client.request("editMonitor", { id, [field]: sent })).toMatchObject({ ok: true });
            expect([field, sent, (await readRow(id))[column]]).toEqual([field, sent, stored]);
        }
    }
});

test("a paused monitor does not start when it is added or edited", async () => {
    for (const active of [false, true]) {
        runs = [];
        expect(await client.request("add", { ...http, active })).toMatchObject({ ok: true });
        const id = await newestID();
        expect(await readRow(id)).toMatchObject({ active: Number(active) });
        expect(await client.request("editMonitor", { id, name: "renamed" })).toMatchObject({ ok: true });
        expect(await readRow(id)).toMatchObject({ active: Number(active), name: "renamed" });
        expect(runs).toEqual(active ? [id, id] : []);
    }
});

test("a stored proxy that is no number is removed when it is sent back", async () => {
    await handlers.store.exec("PRAGMA foreign_keys = OFF");
    const id = await insert({ type: "manual", proxy_id: "text" });
    expect(await client.request("editMonitor", { id, name: "renamed" })).toMatchObject({ ok: true });
    expect(await readRow(id)).toMatchObject({ proxy_id: "text" });
    expect(await client.request("editMonitor", { id, proxyId: "text" })).toMatchObject({ ok: true });
    expect(await readRow(id)).toMatchObject({ proxy_id: null });
    expect(await client.request("editMonitor", { id, proxyId: "other" })).toEqual({
        ok: false,
        msg: "Assigned proxy is unavailable for this monitor",
    });
});
