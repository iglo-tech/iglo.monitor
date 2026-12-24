import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import dgram from "node:dgram";
import { once } from "node:events";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let admin: Client;

/** The field that sets each monitor column that cannot be null, unless it is the name in camel case. */
const fields = new Map([
    ["accepted_statuscodes_json", "accepted_statuscodes"],
    ["created_date", "created_date"],
    ["ping_count", "ping_count"],
    ["ping_numeric", "ping_numeric"],
    ["ping_per_request_timeout", "ping_per_request_timeout"],
    ["screenshot_delay", "screenshot_delay"],
]);

const camelCase = (column: string) => column.replaceAll(/_(\w)/g, (_match, letter: string) => letter.toUpperCase());
const fieldOf = (column: string) => fields.get(column) ?? camelCase(column);

const push = (values: Fields = {}) => monitorPayload({ type: "push", interval: 3600, ...values });
const stored = () => server.query("SELECT * FROM monitor ORDER BY id");
const group = (children?: unknown) => ({ type: "group", andOr: "and", children });
const refused = (msg: string) => ({ ok: false, msg });

async function add(values: Fields) {
    const reply = record(await admin.request("add", values));
    expect(reply).toMatchObject({ ok: true });
    return number(reply.monitorID);
}

async function load(id: number) {
    return record(record(await admin.request("getMonitor", id)).monitor);
}

function without(monitor: Fields, field: string) {
    return Object.fromEntries(Object.entries(monitor).filter(([name]) => name !== field));
}

beforeAll(async () => {
    ({ server, client: admin } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

test("no required column of a monitor leads to a raw error when its field is null or left out", async () => {
    const columns = server
        .query(`SELECT name FROM pragma_table_info('monitor') WHERE "notnull" = 1 AND pk = 0`)
        .map(({ name }) => String(name));
    expect(columns).toContain("packet_size");
    const id = await add(push());
    const loaded = await load(id);

    for (const column of columns) {
        const field = fieldOf(column);
        const nulls = [...new Set([field, column, camelCase(column)])].map((name) => ({ [name]: null }));
        for (const [event, monitor] of [
            ["add", push()],
            ["editMonitor", loaded],
        ] as const) {
            const changed = nulls.map((value) => ({ ...without(monitor, field), ...value }));
            for (const values of [...changed, without(monitor, field)]) {
                const before = stored();
                const reply = record(await admin.request(event, values));
                const sent = Object.keys(values).filter((name) => !(name in monitor) || name === field);
                const label = `${event} ${column}, sent as ${sent.join()}: ${String(reply.msg)}`;
                expect(label).not.toMatch(/constraint failed|is not an object|is not a function/);
                if (reply.ok !== true) {
                    expect(stored(), label).toEqual(before);
                }
            }
        }
        expect(await admin.request("editMonitor", loaded)).toMatchObject({ ok: true });
    }
});

test("a wrong value is refused with the name of the field", async () => {
    const id = await add(push());
    const loaded = await load(id);
    for (const field of [
        "method",
        "packetSize",
        "packet_size",
        "mqttCheckType",
        "mqtt_check_type",
        "wsSubprotocol",
        "ws_subprotocol",
        "pingCount",
        "ping_count",
        "ping_per_request_timeout",
        "screenshot_delay",
    ]) {
        const answer = refused(`${field} must not be null`);
        expect(await admin.request("add", push({ [field]: null }))).toEqual(answer);
        expect(await admin.request("editMonitor", { ...loaded, [field]: null })).toEqual(answer);
    }
    for (const field of ["active", "created_date"]) {
        expect(await admin.request("add", push({ [field]: null }))).toEqual(refused(`${field} must not be null`));
        expect(await admin.request("editMonitor", { ...loaded, [field]: null })).toMatchObject({ ok: true });
    }
    for (const codes of [null, "200-299", {}]) {
        const answer = refused("accepted_statuscodes must be a list");
        expect(await admin.request("add", push({ accepted_statuscodes: codes }))).toEqual(answer);
        expect(await admin.request("editMonitor", { ...loaded, accepted_statuscodes: codes })).toEqual(answer);
    }
    const before = stored();
    for (const conditions of ["[]", "", {}, 0, false, [null], ["a"], [[]], [group()], [group([null])]]) {
        const answer = refused("conditions must be a list of conditions");
        expect(await admin.request("add", push({ conditions }))).toEqual(answer);
        expect(await admin.request("editMonitor", { ...loaded, conditions })).toEqual(answer);
    }
    const answer = refused("accepted_statuscodes_json is not accepted, send a list as accepted_statuscodes");
    const listed = '["200-299"]';
    for (const codes of [null, "null", "[200]", "5", "{}", '"200-299"', "abc", listed]) {
        const sent = { accepted_statuscodes_json: codes };
        const [added, edited] = [push(), loaded].map((monitor) => without(monitor, "accepted_statuscodes"));
        expect(await admin.request("add", { ...added, ...sent })).toEqual(answer);
        expect(await admin.request("editMonitor", { ...edited, ...sent })).toEqual(answer);
    }
    expect(stored()).toEqual(before);

    const both = await add(push({ accepted_statuscodes: ["201"], accepted_statuscodes_json: "null" }));
    expect((await load(both)).accepted_statuscodes).toEqual(["201"]);
});

test("an on/off field takes only true, false, 1, 0 or null", async () => {
    const columns = server
        .query("SELECT name FROM pragma_table_info('monitor') WHERE lower(type) = 'boolean'")
        .map(({ name }) => String(name));
    expect(columns).toContain("ignore_tls");
    const id = await add(push({ active: false }));
    const loaded = await load(id);

    for (const column of columns) {
        const field = fieldOf(column);
        expect([field, typeof loaded[field]]).toEqual([field, "boolean"]);
        // An edit ignores "active".
        const events = field === "active" ? ["add"] : ["add", "editMonitor"];
        for (const event of events) {
            const monitor = event === "add" ? push({ active: false }) : loaded;
            const before = stored();
            for (const name of new Set([field, column])) {
                for (const value of ["false", "true", "0", "1", "", 2, [], {}]) {
                    expect(await admin.request(event, { ...monitor, [name]: value })).toEqual(
                        refused(`${name} must be true or false`)
                    );
                }
            }
            expect(stored()).toEqual(before);

            const accepted = [[true, 1], [1, 1], [false, 0], [0, 0], ...(field === "active" ? [] : [[null, 0]])];
            for (const [value, saved] of accepted) {
                const reply = record(await admin.request(event, { ...monitor, [field]: value }));
                expect([field, value, reply.ok]).toEqual([field, value, true]);
                const row = server.row(
                    `SELECT "${column}" AS saved FROM monitor WHERE id = ?`,
                    number(reply.monitorID)
                );
                expect([field, value, row?.saved]).toEqual([field, value, saved]);
            }
        }
    }
});

test("a field that is left out keeps its stored value on edit and gets the default on add", async () => {
    const expression = { type: "expression", andOr: "and", variable: "record", operator: "equals", value: "a" };
    const conditions = [expression, { type: "group", andOr: "or", children: [expression] }];
    const values = { method: "POST", accepted_statuscodes: ["201"], conditions };
    const id = await add(push(values));
    const loaded = await load(id);
    for (const [field, value] of [
        ["method", "GET"],
        ["accepted_statuscodes", ["200-299"]],
        ["conditions", []],
    ] as const) {
        expect(await admin.request("editMonitor", without(loaded, field))).toMatchObject({ ok: true });
        expect(await load(id)).toMatchObject(values);
        const added = await add(without(push(values), field));
        expect(await load(added)).toMatchObject({ ...values, [field]: value });
    }

    expect(await admin.request("editMonitor", { ...loaded, conditions: null })).toMatchObject({ ok: true });
    expect(server.row("SELECT conditions FROM monitor WHERE id = ?", id)).toEqual({ conditions: "[]" });
});

test("a monitor whose stored conditions are null is checked and can be saved", async () => {
    const resolver = dgram.createSocket("udp4");
    // Answers every question with the address 192.0.2.1.
    resolver.on("message", (query, { address, port }) => {
        const question = query.subarray(12, query.indexOf(0, 12) + 5);
        const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
        const answer = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1]);
        resolver.send(Buffer.concat([header, question, answer]), port, address);
    });
    resolver.bind(0, "127.0.0.1");
    await once(resolver, "listening");
    try {
        const id = await add(
            monitorPayload({
                type: "dns",
                interval: 3600,
                active: false,
                hostname: "host.test",
                dns_resolve_type: "A",
                dns_resolve_server: "127.0.0.1",
                port: resolver.address().port,
            })
        );
        const database = new Database(server.databasePath, { strict: true });
        database.run("UPDATE monitor SET conditions = 'null' WHERE id = ?", [id]);
        database.close();

        expect(await admin.request("resumeMonitor", id)).toMatchObject({ ok: true });
        const beat = () => server.row("SELECT status, msg FROM heartbeat WHERE monitor_id = ?", id);
        await until(() => beat() !== undefined && beat() !== null, "the first check");
        expect(beat()).toEqual({ status: 1, msg: "Records: 192.0.2.1" });

        expect(await admin.request("editMonitor", await load(id))).toMatchObject({ ok: true });
        expect(server.row("SELECT conditions FROM monitor WHERE id = ?", id)).toEqual({ conditions: "[]" });
    } finally {
        resolver.close();
    }
});
