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

/** What `getMonitor` returns and an edit does not store. The values differ from those of a new monitor. */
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

/** What only the form uses. */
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

test("a new monitor may have some of the read-only fields, and the others are refused", async () => {
    const accepted: Fields = {};
    const refused: Array<string> = [];
    for (const [name, value] of Object.entries(readOnly).filter(([field]) => field !== "active")) {
        const before = count();
        const reply = record(await client.request("add", manual({ [name]: value })));
        if (reply.ok === true) {
            accepted[name] = row(number(reply.monitorID))[name];
        } else {
            expect(reply).toEqual({ ok: false, msg: `Refusing to store unknown column monitor.${name}` });
            expect(count()).toBe(before);
            refused.push(name);
        }
    }
    // Issue #114 changes both: a new monitor will ignore them, as an edit does.
    expect(accepted).toEqual({ dns_last_result: "other", weight: 1 });
    expect(refused).toEqual([
        "childrenIDs",
        "forceInactive",
        "includeSensitiveData",
        "maintenance",
        "path",
        "pathName",
        "tags",
    ]);
});

test("fields that only the form uses are not stored", async () => {
    const id = await add(manual(formOnly));
    const plain = await add(manual());
    const { id: _id, created_date: _created, ...stored } = row(id);
    expect(row(plain)).toMatchObject(stored);
    // Issue #114 changes this: the form will not send them, and the server will refuse them.
    expect(await edit({ ...(await load(id)), ...formOnly })).toEqual(saved(id));
    expect(row(id)).toMatchObject(stored);
});

test("a name that the server does not know is refused for a new monitor and ignored by an edit", async () => {
    const before = count();
    expect(await client.request("add", manual({ intervall: 90 }))).toEqual({
        ok: false,
        msg: "Refusing to store unknown column monitor.intervall",
    });
    expect(count()).toBe(before);

    const id = await add(manual());
    const stored = row(id);
    // Issue #114 changes this: an edit will refuse the name too.
    expect(await edit({ ...(await load(id)), intervall: 90 })).toEqual(saved(id));
    expect(row(id)).toEqual(stored);
});

test("a new monitor may have the name of a column instead of the field, and an edit ignores it", async () => {
    const columns: Fields = {
        mqtt_topic: "topic",
        json_path: "$.path",
        snmp_oid: "1.3.6.1",
        created_date: "2020-01-01",
    };
    // Issue #114 changes both: each field will have one name, and any other will be refused.
    const id = await add(manual(columns));
    expect(row(id)).toMatchObject(columns);
    expect(await load(id)).toMatchObject({ mqttTopic: "topic", jsonPath: "$.path", snmpOid: "1.3.6.1" });

    const others = Object.fromEntries(Object.keys(columns).map((name) => [name, "other"]));
    expect(await edit({ ...(await load(id)), ...others })).toEqual(saved(id));
    expect(row(id)).toMatchObject(columns);
});

test("a new monitor without a name is stored", async () => {
    const { name: _, ...unnamed } = manual();
    // Issue #114 changes this: the name will be required.
    const id = await add(unnamed);
    expect(row(id).name).toBeNull();
    expect(await load(id)).toMatchObject({ name: null, path: [null], pathName: "" });
});

test("a blank name is stored for a new monitor and by an edit", async () => {
    // Issue #114 changes this: both will be refused.
    for (const name of ["", "  "]) {
        const id = await add(manual({ name }));
        expect(row(id).name).toBe(name);
        const named = await add(manual());
        expect(await edit({ ...(await load(named)), name })).toEqual(saved(named));
        expect(row(named).name).toBe(name);
    }
});
