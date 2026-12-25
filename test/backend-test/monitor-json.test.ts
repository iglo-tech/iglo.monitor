import { afterEach, beforeEach, expect, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { loadMonitor } from "@/../test/monitors";
import { expectedMonitorColumns } from "@/db/schema/expected-schema";
import { packResponse } from "@/server/stored-response";
import { alertDetails } from "@/server/alert-details";
import { SENSITIVE_SETTINGS } from "@/server/connection-error";

/** What clients and alerts get for a monitor, whatever the database holds. */

type Column = (typeof expectedMonitorColumns)[number];
type JsonValue = string | number | boolean | null | Array<JsonValue> | { [name: string]: JsonValue };
type Json = Record<string, JsonValue>;

const TYPES = [
    "http",
    "keyword",
    "json-query",
    "ping",
    "push",
    "docker",
    "radius",
    "kafka-producer",
    "real-browser",
    "tailscale-ping",
    "websocket-upgrade",
    "dns",
    "postgres",
    "mqtt",
    "smtp",
    "group",
    "snmp",
    "grpc-keyword",
    "mongodb",
    "rabbitmq",
    "sip-options",
    "gamedig",
    "steam",
    "port",
    "manual",
    "globalping",
    "redis",
    "system-service",
    "sqlserver",
    "mysql",
    "oracledb",
    "a type of another version",
];
const USUAL_TEXT: Partial<Record<Column, string>> = {
    accepted_statuscodes_json: '["200-299","304"]',
    conditions: '[{"type":"expression","variable":"record","operator":"equals","value":"a"}]',
    kafka_producer_brokers: '["broker:9092"]',
    kafka_producer_sasl_options: '{"mechanism":"plain","username":"user","password":"kafka secret"}',
    rabbitmq_nodes: '["http://node:15672"]',
    snmp_version: "3",
};
/** They belong to the test itself, or name another row. */
const FIXED = new Set<Column>(["id", "name", "type", "user_id", "parent", "created_date"]);
const changeable = expectedMonitorColumns.filter((column) => !FIXED.has(column));
const ODD_VALUES = {
    "no value": null,
    zero: 0,
    one: 1,
    "a fraction": 1.5,
    "empty text": "",
    "a number as text": "5",
    text: "odd text",
    "broken JSON": '{"a":',
    "a JSON list": '[1,"2"]',
    "a JSON object": '{"a":1}',
    bytes: new Uint8Array([1, 2]),
};

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let usualValues: Partial<Record<Column, string | number>>;
let lastID: number;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    lastID = 0;
    await handlers.store.exec("PRAGMA foreign_keys = OFF");
    await handlers.store.exec("PRAGMA synchronous = OFF");
    const info = await handlers.store.getAll("PRAGMA table_info(monitor)");
    const kinds = new Map(info.map((column) => [column.name, String(column.type)]));
    usualValues = Object.fromEntries(
        changeable.map((column, index) => {
            const kind = kinds.get(column) ?? "";
            const other = /bool/i.test(kind) ? 1 : 100 + index;
            return [column, /text|char/i.test(kind) ? (USUAL_TEXT[column] ?? `${column} text`) : other];
        })
    );
});

afterEach(() => handlers.dispose());

/** Adds a monitor that has a value of its own in every column, but for the changed ones. */
async function addMonitor(
    name: string,
    type: string,
    changes: Partial<Record<Column, string | number | Uint8Array | null>> = {}
) {
    lastID += 1;
    const row = { ...usualValues, ...changes, id: lastID, user_id: 1, name, type };
    await handlers.store.exec(
        `INSERT INTO monitor (${Object.keys(row).join(", ")})
         VALUES (${Object.keys(row)
             .map(() => "?")
             .join(", ")})`,
        Object.values(row)
    );
    return lastID;
}

/** The list as it arrives, by the ID of the monitor. */
async function list() {
    const text = JSON.stringify(await handlers.server.sendMonitorList({ userID: 1 }));
    const sent: Record<string, Json> = JSON.parse(text);
    return sent;
}

const time = "2026-08-07 12:00:00.000";

/** What the alerts of a monitor say about it. */
async function describeForAlert(monitorID: number): Promise<Json> {
    const { repositories, server, store } = handlers;
    const beat = { id: 1, monitor_id: monitorID, status: 0, time, end_time: time, important: true };
    const monitor = await loadMonitor(store, monitorID);
    const details = await repositories.runPromise(alertDetails(server, monitor, beat));
    const text = JSON.stringify(details.monitor());
    const sent: Json = JSON.parse(text);
    return sent;
}

const asJson = (value: unknown) => (typeof value === "number" ? value : String(value));

/** The list sends the stored numbers as they are, and an alert those that the check used, which are in range. */
async function usedNumbers(monitorID: number): Promise<Json> {
    const used = await loadMonitor(handlers.store, monitorID);
    return {
        interval: used.interval,
        maxredirects: used.maxredirects,
        maxretries: used.maxretries,
        packetSize: asJson(used.packet_size),
        ping_count: asJson(used.ping_count),
        ping_per_request_timeout: asJson(used.ping_per_request_timeout),
        port: used.port,
        responseMaxLength: used.response_max_length,
        retryInterval: used.retry_interval,
        timeout: used.timeout,
    };
}

const without = (json: Json, names: ReadonlyArray<string>) =>
    Object.fromEntries(Object.entries(json).filter(([name]) => !names.includes(name)));

const missing = (whole: Json, part: Json) =>
    Object.keys(whole)
        .filter((name) => !(name in part))
        .sort();

test("every type has the same fields, and an alert leaves out the secret ones", async () => {
    const ids: Array<number> = [];
    for (const type of TYPES) {
        ids.push(await addMonitor("monitor", type));
    }
    const sent = await list();
    const [first = 0] = ids;
    const secret = missing(sent[first] ?? {}, await describeForAlert(first));
    expect(sent[first]).toMatchSnapshot("a monitor for its owner");
    expect(secret).toMatchSnapshot("fields that only the owner gets");
    expect(new Set(secret)).toEqual(new Set(Object.keys(SENSITIVE_SETTINGS)));
    for (const [index, id] of ids.entries()) {
        const expected = { ...sent[first], id, type: TYPES[index] ?? "" };
        expect(sent[id]).toEqual(expected);
        expect(await describeForAlert(id)).toEqual({
            ...without(expected, secret),
            ...(await usedNumbers(id)),
            includeSensitiveData: false,
        });
    }
});

test("an odd value changes only its own field", async () => {
    const usualID = await addMonitor("monitor", "http");
    const cases: Array<{ id: number; column: Column; value: string }> = [];
    const refused: Array<string> = [];
    for (const column of changeable) {
        for (const [value, odd] of Object.entries(ODD_VALUES)) {
            try {
                const id = await addMonitor("monitor", "http", { [column]: odd });
                cases.push({ id, column, value });
            } catch (error) {
                refused.push(`${column}: ${value}: ${String(error)}`);
            }
        }
    }
    const sent = await list();
    const usual = sent[usualID] ?? {};
    const changes: Record<string, Record<string, string>> = {};
    for (const { id, column, value } of cases) {
        const json = sent[id] ?? {};
        const names = [...new Set([...Object.keys(usual), ...Object.keys(json)])];
        const changed = names.filter((name) => name !== "id" && !Bun.deepEquals(json[name], usual[name]));
        changes[column] ??= {};
        changes[column][value] = changed.map((name) => `${name}=${JSON.stringify(json[name])}`).join(", ");
    }
    expect(changes).toMatchSnapshot("changed fields");
    expect(refused).toMatchSnapshot("values that the database refuses");
});

const secretsOf = (json: Json) => Object.keys(json).filter((name) => /pass|secret|token|key$/i.test(name));

test("an alert treats odd values like the list, and never has a secret", async () => {
    const { store } = handlers;
    for (const odd of [null, "odd text", '{"a":']) {
        const id = await addMonitor("monitor", "http");
        for (const column of changeable) {
            await store.exec(`UPDATE OR IGNORE monitor SET "${column}" = ? WHERE id = ?`, [odd, id]);
        }
        const forOwner = (await list())[id] ?? {};
        const forAlert = await describeForAlert(id);
        expect(forAlert).toEqual({
            ...without(forOwner, missing(forOwner, forAlert)),
            ...(await usedNumbers(id)),
            includeSensitiveData: false,
        });
        expect(secretsOf(forAlert)).toEqual([]);
        expect(missing(forOwner, forAlert)).toMatchSnapshot(`fields that only the owner gets with ${odd}`);
    }
});

test("a monitor has its groups, monitors, tags, notifications and maintenance", async () => {
    const { server, store } = handlers;
    const [group, child, loop, foreign] = [
        await addMonitor("group", "group"),
        await addMonitor("child", "http"),
        await addMonitor("loop", "group"),
        await addMonitor("foreign", "http"),
    ];
    await store.exec("UPDATE monitor SET parent = ? WHERE id = ?", [group, child]);
    await store.exec("UPDATE monitor SET parent = id WHERE id = ?", [loop]);
    await store.exec("UPDATE monitor SET active = 0 WHERE id = ?", [group]);
    await store.exec("UPDATE monitor SET user_id = 2 WHERE id = ?", [foreign]);
    await store.exec("INSERT INTO tag (id, name, color) VALUES (1, 'first', '#111'), (2, 'second', '#222')");
    await store.exec("INSERT INTO monitor_tag (monitor_id, tag_id, value) VALUES (?, 1, 'a'), (?, 2, NULL)", [
        child,
        child,
    ]);
    await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (1, 'hook', 1, '{}')");
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (?, 1), (?, 99)", [
        child,
        child,
    ]);
    await store.exec(
        "INSERT INTO maintenance (id, title, description, user_id, strategy, active) VALUES (1, 'open', '', 1, 'manual', 1), (2, 'closed', '', 1, 'manual', 0)"
    );
    await store.exec("INSERT INTO monitor_maintenance (monitor_id, maintenance_id) VALUES (?, 1), (?, 2)", [
        group,
        loop,
    ]);
    await server.loadMaintenanceList();

    const names = ["path", "pathName", "parent", "childrenIDs", "active", "forceInactive"];
    const related = (json: Json) =>
        Object.fromEntries([...names, "notificationIDList", "tags", "maintenance"].map((name) => [name, json[name]]));
    const sent = await list();
    expect(Object.keys(sent)).toEqual([group, child, loop].map(String));
    for (const [name, id] of Object.entries({ group, child, loop })) {
        expect(related(sent[id] ?? {})).toMatchSnapshot(name);
        expect(related(await describeForAlert(id))).toEqual(related(sent[id] ?? {}));
    }
});

test("an alert has every field of the result, with its answer as text and its time in the timezone of the server", async () => {
    const { repositories, server, store } = handlers;
    await server.setTimezone("Asia/Tokyo");
    const monitor = await loadMonitor(store, await addMonitor("monitor", "http"));
    const response = await packResponse("the answer", 1024);
    const beat = { id: 1, monitor_id: monitor.id, status: 0, time, end_time: time, important: true, response };
    const details = await repositories.runPromise(alertDetails(server, monitor, beat));
    const heartbeat: object = details.heartbeat;
    expect(heartbeat).toEqual({
        monitorID: monitor.id,
        status: 0,
        time,
        important: true,
        response: "the answer",
        timezone: "Asia/Tokyo",
        timezoneOffset: "+09:00",
        localDateTime: "2026-08-07 21:00:00",
    });
});
