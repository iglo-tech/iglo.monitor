import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

/** The names of the fields that a client may send with a monitor, apart from the values. */

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

const manual = (values: Fields = {}) => monitorPayload({ type: "manual", active: false, ...values });
const row = (id: number) => record(server.row("SELECT * FROM monitor WHERE id = ?", id));
const count = () => server.query("SELECT id FROM monitor").length;

async function add(monitor: Fields) {
    const reply = record(await client.request("add", monitor));
    expect(reply).toEqual({ ok: true, msg: "successAdded", msgi18n: true, monitorID: expect.any(Number) });
    return number(reply.monitorID);
}

async function load(id: number) {
    return record(record(await client.request("getMonitor", id)).monitor);
}

const edit = (monitor: Fields) => client.request("editMonitor", monitor);
const saved = (monitorID: number) => ({ ok: true, msg: "Saved.", msgi18n: true, monitorID });

/** What `getMonitor` returns and no client can store, except `active` of a new monitor. The values differ from those of a new monitor. */
const readOnly: Fields = {
    active: true,
    childrenIDs: [999],
    dns_last_result: "other",
    forceInactive: true,
    includeSensitiveData: false,
    maintenance: true,
    path: ["Other"],
    pathName: "Other",
    tags: [{ tag_id: 999, monitor_id: 999, name: "other", color: "#111111", value: "" }],
    weight: 1,
};

/** What only the form used, and sent before the server refused it. */
const formOnly: Fields = {
    globalpingdnsresolvetypeoptions: ["A"],
    humanReadableInterval: "1 minute",
    resendInterval: 1,
    responsecheck: "keyword",
};

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());
afterEach(() => expect(server.repeatedReplies()).toEqual([]));

test("an edit accepts what getMonitor and the monitor list return, and stores no read-only field", async () => {
    const id = await add(manual());
    const stored = row(id);
    const loaded = await load(id);
    expect(Object.keys(loaded)).toEqual(expect.arrayContaining(Object.keys(readOnly)));
    const mark = client.mark();
    await client.request("getMonitorList");
    const listed = record(record((await client.next(mark, "monitorList"))[0])[id]);
    for (const monitor of [loaded, listed, { ...loaded, ...readOnly }]) {
        expect(await edit(monitor)).toEqual(saved(id));
        expect(row(id)).toEqual(stored);
    }
    expect(await load(id)).toEqual(loaded);
});

test("a new monitor ignores the read-only fields", async () => {
    const plain = row(await add(manual()));
    const { active: _, ...ignored } = readOnly;
    const id = await add(manual({ ...ignored, id: plain.id, unreadableSettings: ["conditions"] }));
    expect(row(id)).toEqual({ ...plain, id, created_date: expect.any(String) });
    expect(id).not.toBe(number(plain.id));
});

/** Adds and edits a monitor with each of these fields, and expects that nothing is stored. */
async function expectRefused(fields: Fields, message: (name: string) => string) {
    const id = await add(manual());
    const loaded = await load(id);
    const before = server.query("SELECT * FROM monitor ORDER BY id");
    for (const [name, value] of Object.entries(fields)) {
        const refused = { ok: false, msg: message(name) };
        expect(await client.request("add", manual({ [name]: value }))).toEqual(refused);
        expect(await edit({ ...loaded, [name]: value })).toEqual(refused);
    }
    expect(server.query("SELECT * FROM monitor ORDER BY id")).toEqual(before);
}

test("a field that the server does not know is refused by name", async () => {
    const unknown = { intervall: 90, user_id: 2, created_date: "2020-01-01", constructor: 1, ...formOnly };
    await expectRefused(unknown, (name) => `${name} is not a field of a monitor`);
});

test("the name of a column is refused, and the error has the name of the field", async () => {
    const names = [
        ["mqtt_topic", "mqttTopic"],
        ["json_path", "jsonPath"],
        ["proxy_id", "proxyId"],
        ["retry_only_on_status_code_failure", "retryOnlyOnStatusCodeFailure"],
        ["expected_tls_alert", "expectedTlsAlert"],
        ["pingCount", "ping_count"],
        ["dnsResolveServer", "dns_resolve_server"],
    ] as const;
    for (const [other, field] of names) {
        await expectRefused({ [other]: 1 }, () => `${other} is not accepted, send ${field} instead`);
    }
});

test("a list or an object is refused where one value belongs", async () => {
    await expectRefused({ hostname: {}, port: [1], parent: { id: 1 } }, (name) => `${name} must be text or a number`);
    await expectRefused({ notificationIDList: "1" }, (name) => `${name} must be an object`);
});

test("a monitor needs a name", async () => {
    const { name: _, ...unnamed } = manual();
    const before = count();
    expect(await client.request("add", unnamed)).toEqual({ ok: false, msg: "name must not be empty" });
    expect(count()).toBe(before);
    for (const name of ["", "  "]) {
        await expectRefused({ name }, () => "name must not be empty");
    }

    const id = await add(manual());
    expect(await edit({ id, description: "Changed" })).toEqual(saved(id));
    expect(row(id)).toMatchObject({ name: "Contract monitor", description: "Changed" });
});
