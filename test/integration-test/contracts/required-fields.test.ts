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

const push = (values: Fields = {}) => monitorPayload({ type: "push", interval: 3600, ...values });
const stored = () => server.query("SELECT * FROM monitor ORDER BY id");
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
        const field =
            fields.get(column) ?? column.replaceAll(/_(\w)/g, (_match, letter: string) => letter.toUpperCase());
        for (const [event, monitor] of [
            ["add", push()],
            ["editMonitor", loaded],
        ] as const) {
            for (const values of [{ ...monitor, [field]: null }, without(monitor, field)]) {
                const before = stored();
                const reply = record(await admin.request(event, values));
                const label = `${event} ${field} ${field in values ? "null" : "left out"}: ${String(reply.msg)}`;
                expect(label).not.toMatch(/constraint failed|is not an object|is not a function/);
                if (reply.ok !== true) {
                    expect(stored(), label).toEqual(before);
                }
            }
        }
        expect(await admin.request("editMonitor", loaded)).toMatchObject({ ok: true });
    }
});

test("null is refused with the name of the field", async () => {
    const id = await add(push());
    const loaded = await load(id);
    for (const field of [
        "method",
        "packetSize",
        "mqttCheckType",
        "wsSubprotocol",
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
});

test("a field that is left out keeps its stored value on edit and gets the default on add", async () => {
    const conditions = [{ type: "expression", andOr: "and", variable: "record", operator: "equals", value: "a" }];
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
