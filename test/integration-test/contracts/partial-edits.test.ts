import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { everyField, monitorPayload } from "./payloads";

/** An edit that leaves out a field keeps its stored value. */

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

const saved = (monitorID: number) => ({ ok: true, msg: "Saved.", msgi18n: true, monitorID });
const refused = (msg: string) => ({ ok: false, msg });

async function add(values: Fields) {
    const reply = record(await client.request("add", monitorPayload({ type: "manual", active: false, ...values })));
    expect(reply).toMatchObject({ ok: true });
    return number(reply.monitorID);
}

const edit = (id: number, values: Fields) => client.request("editMonitor", { ...values, id });
const row = (id: number) => record(server.row("SELECT * FROM monitor WHERE id = ?", id));
const links = (id: number) =>
    server.query("SELECT id, notification_id FROM monitor_notification WHERE monitor_id = ? ORDER BY id", id);
const differences = (before: Fields, after: Fields) =>
    Object.keys(before).filter((column) => !Bun.deepEquals(before[column], after[column]));

function write(statement: string) {
    const database = new Database(server.databasePath, { strict: true });
    database.run("PRAGMA foreign_keys = OFF");
    database.run(statement);
    database.close();
}

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    for (const name of ["one", "two"]) {
        const port = name === "one" ? 8001 : 8002;
        await client.request("addProxy", { protocol: "http", host: `${name}.test`, port, auth: false }, null);
        await client.request("addDockerHost", { name, dockerType: "tcp", dockerDaemon: "tcp://docker.test" }, null);
        await client.request("addRemoteBrowser", { name, url: `ws://${name}.test` }, null);
        await client.request("addNotification", { name, type: "webhook" }, null);
    }
});

afterAll(() => server?.dispose());

test("each field can be left out, and only its own column then keeps the old value", async () => {
    const [old, changed]: Array<Fields> = [everyField(1), everyField(2)].map((fields) => ({
        ...fields,
        manual_status: fields.type === "http" ? 0 : 1,
    }));
    const id = await add(old);
    const before = row(id);
    const oldLinks = links(id);
    expect(await edit(id, {})).toEqual(saved(id));
    expect([row(id), links(id)]).toEqual([before, oldLinks]);

    expect(await edit(id, changed)).toEqual(saved(id));
    const after = row(id);
    const kept: Array<string> = [];
    for (const field of Object.keys(changed).filter((name) => name !== "parent" && name !== "notificationIDList")) {
        expect(await edit(id, old)).toEqual(saved(id));
        expect(row(id)).toEqual(before);
        const { [field]: _, ...others } = changed;
        expect(await edit(id, others)).toEqual(saved(id));
        const columns = differences(after, row(id));
        expect([field, columns.length]).toEqual([field, 1]);
        expect(columns.map((column) => row(id)[column])).toEqual(columns.map((column) => before[column]));
        kept.push(...columns);
    }
    // A new column fails in "changes with editMonitor" until `everyField` has it, and then here.
    expect(new Set(kept)).toEqual(new Set(differences(before, after)));
});

test("a monitor whose stored name is empty can be moved into a group and keeps that name", async () => {
    const group = await add({ type: "group" });
    for (const name of ["", "  "]) {
        const id = await add({});
        server.execute("UPDATE monitor SET name = ? WHERE id = ?", name, id);
        const before = row(id);
        expect(await edit(id, { parent: group })).toEqual(saved(id));
        expect(row(id)).toEqual({ ...before, parent: group });
    }
});

test("null clears a field or is refused by name, and changes nothing else", async () => {
    const fields: Fields = { ...everyField(1), parent: await add({ type: "group" }), manual_status: 1 };
    const id = await add(fields);
    const cleared = new Set<unknown>([null, 0, "[]", "null"]);
    const before = row(id);
    const refusals: Fields = {};
    for (const field of Object.keys(fields).filter((name) => name !== "notificationIDList")) {
        const reply = record(await edit(id, { [field]: null }));
        const columns = differences(before, row(id));
        if (reply.ok === true) {
            const values = columns.map((column) => row(id)[column]);
            expect([field, values.length, cleared.has(values[0] ?? null)]).toEqual([field, 1, true]);
        } else {
            expect(columns).toEqual([]);
            refusals[field] = reply.msg;
        }
        expect(await edit(id, fields)).toEqual(saved(id));
        expect(row(id)).toEqual(before);
    }
    const required = [
        "name",
        "wsSubprotocol",
        "method",
        "packetSize",
        "mqttCheckType",
        "screenshot_delay",
        "ping_count",
        "ping_per_request_timeout",
    ];
    expect(refusals).toEqual({
        ...Object.fromEntries(required.map((field) => [field, `${field} must not be null`])),
        type: "type must not be empty",
        url: "Monitor URL must use HTTP or HTTPS",
        accepted_statuscodes: "accepted_statuscodes must be a list",
        interval: "Interval must be an integer between 1 and 2073600 seconds",
        retryInterval: "Retry interval must be an integer between 1 and 2073600 seconds",
        maxretries: "Retries must be an integer between 0 and 100",
        timeout: "Timeout must be 0 or a finite number between 0.1 and 2073600 seconds",
        maxredirects: "Max redirects must be an integer between 0 and 100",
        responseMaxLength: "Response max length must be an integer between 0 and 1048576 bytes",
    });
});

test("the notifications and the group stay if they are left out", async () => {
    const group = await add({ type: "group" });
    const id = await add({ parent: group, notificationIDList: { 1: true, 2: true } });
    const child = await add({ parent: group });
    const before = links(id);
    expect(before).toHaveLength(2);
    expect(await edit(id, { name: "Renamed" })).toEqual(saved(id));
    expect([row(id).parent, links(id)]).toEqual([group, before]);

    for (const none of [{}, null]) {
        expect(await edit(id, { notificationIDList: { 1: true } })).toEqual(saved(id));
        expect(links(id)).toHaveLength(1);
        expect(await edit(id, { notificationIDList: none })).toEqual(saved(id));
        expect(links(id)).toEqual([]);
    }

    // The type that is left out is still "group", so the group keeps its monitors.
    expect(await edit(group, { name: "Renamed group" })).toEqual(saved(group));
    expect([row(id).parent, row(child).parent]).toEqual([group, group]);
    expect(await edit(id, { parent: null })).toEqual(saved(id));
    expect(await edit(group, { type: "manual" })).toEqual(saved(group));
    expect([row(id).parent, row(child).parent]).toEqual([null, null]);
});

test("a monitor with an address without a scheme can be added, edited and moved", async () => {
    const group = await add({ type: "group" });
    for (const type of ["http", "keyword", "json-query"]) {
        const id = await add({ type, url: "monitored.test:8080/health" });
        expect(await edit(id, { name: "Renamed" })).toEqual(saved(id));
        expect(await edit(id, { parent: group })).toEqual(saved(id));
        expect(row(id)).toMatchObject({ name: "Renamed", parent: group, url: "monitored.test:8080/health" });
        for (const url of ["monitored.test", "[::1]:8080", "monitored.test:99999"]) {
            expect(await edit(id, { url })).toEqual(refused("Monitor URL must use HTTP or HTTPS"));
        }
        expect(await edit(id, { url: ["https://monitored.test"] })).toEqual(refused("url must be text or a number"));
    }
    const node = await add({ type: "rabbitmq", rabbitmqNodes: ["http://node.test:15672"] });
    expect(await edit(node, { rabbitmqNodes: ["node.test:15672"] })).toEqual(
        refused("RabbitMQ node URLs must use HTTP or HTTPS")
    );
});

test("the stored values count when only a part of a monitor is sent", async () => {
    const id = await add({ url: "ftp://monitored.test", rabbitmqNodes: ["ftp://node.test"] });
    const before = row(id);
    expect(await edit(id, { type: "http" })).toEqual(refused("Monitor URL must use HTTP or HTTPS"));
    expect(await edit(id, { type: "rabbitmq" })).toEqual(refused("RabbitMQ node URLs must use HTTP or HTTPS"));
    expect(await edit(id, { type: "ping", timeout: 1, ping_per_request_timeout: 2 })).toMatchObject({ ok: false });
    expect(row(id)).toEqual(before);
    expect(await edit(id, { type: "http", url: "https://monitored.test" })).toEqual(saved(id));

    const proxy = { protocol: "https", host: "tls.test", port: 8443, auth: false, active: true };
    const proxyId = record(await client.request("addProxy", proxy, null)).id;
    expect(await edit(id, { proxyId })).toEqual(saved(id));
    expect(await edit(id, { ignoreTls: true })).toEqual(
        refused("Ignore TLS with an HTTPS proxy is not supported by the Bun fetch HTTP client")
    );
    expect(await edit(id, { proxyId: String(proxyId) })).toMatchObject({ ok: false });
    expect(row(id)).toMatchObject({ proxy_id: proxyId, ignore_tls: 0 });
});

test("a Docker host or remote browser that is gone matters only to a type that uses it", async () => {
    const id = await add({ docker_host: 1, remote_browser: 1, docker_container: "container" });
    write(`UPDATE monitor SET docker_host = 999, remote_browser = 999 WHERE id = ${id}`);
    expect(await edit(id, { name: "Renamed" })).toEqual(saved(id));
    expect(await edit(id, { type: "docker" })).toEqual(refused("docker host not found"));
    expect(await edit(id, { type: "real-browser" })).toEqual(refused("Remote browser not found"));
    expect(await edit(id, { docker_host: 999 })).toEqual(refused("docker host not found"));
    expect(row(id)).toMatchObject({ name: "Renamed", type: "manual" });
    expect(await edit(id, { type: "docker", docker_host: 1 })).toEqual(saved(id));
});

test("two edits of different fields at once both count", async () => {
    const id = await add({ description: "old" });
    const second = await server.connect();
    await second.login();
    const replies = await Promise.all([
        edit(id, { name: "New name" }),
        second.request("editMonitor", { id, description: "new" }),
    ]);
    expect(replies).toEqual([saved(id), saved(id)]);
    expect(row(id)).toMatchObject({ name: "New name", description: "new" });
    second.close();
});

test("only the columns of the sent fields are written", async () => {
    const id = await add({ hostname: "host.test" });
    write("CREATE TRIGGER no_hostname BEFORE UPDATE OF hostname ON monitor BEGIN SELECT RAISE(ABORT, 'written'); END");
    expect(await edit(id, { name: "Renamed" })).toEqual(saved(id));
    expect(await edit(id, { hostname: "other.test" })).toEqual(refused("written"));
    write("DROP TRIGGER no_hostname");
});

test("a password that is left out stays, and no reply tells its value", async () => {
    const secrets = {
        basic_auth_pass: "secret-basic",
        bearer_token: "secret-bearer",
        mqttPassword: "secret-mqtt",
        headers: '{"authorization":"secret-header"}',
        databaseConnectionString: "postgres://user:secret-database@database.test/db",
    };
    const id = await add(secrets);
    const before = row(id);
    expect(await edit(id, { name: "Renamed" })).toEqual(saved(id));
    expect(row(id)).toEqual({ ...before, name: "Renamed" });

    write(`UPDATE monitor SET headers = 'secret-header is not JSON', database_query = 'secret-query' WHERE id = ${id}`);
    const replies = [
        await edit(id, { name: "Again" }),
        await edit(id, { interval: 0 }),
        await edit(id, { headers: "{}", type: "mongodb" }),
        await edit(id, { headers: "{}", type: "http", url: "none" }),
    ];
    for (const reply of replies) {
        expect(reply).toMatchObject({ ok: false });
        expect(JSON.stringify(reply)).not.toContain("secret");
    }
    expect(row(id)).toMatchObject({ name: "Renamed", basic_auth_pass: "secret-basic" });
});

test("a monitor always has a type", async () => {
    const group = await add({ type: "group" });
    const child = await add({ parent: group });
    const { type: _, ...untyped } = monitorPayload();
    const count = server.query("SELECT id FROM monitor").length;
    expect(await client.request("add", untyped)).toEqual(refused("type must not be empty"));
    for (const type of [null, "", " ", 1]) {
        expect(await edit(group, { type })).toEqual(refused("type must not be empty"));
        expect(await client.request("add", { ...untyped, type })).toEqual(refused("type must not be empty"));
    }
    expect(server.query("SELECT id FROM monitor")).toHaveLength(count);
    expect([row(group).type, row(child).parent]).toEqual(["group", group]);
});

test("a monitor cannot be saved with null as its name", async () => {
    const id = await add({ name: "Named" });
    const noName = refused("name must not be null");
    expect(await edit(id, { name: null })).toEqual(noName);
    expect(await client.request("add", monitorPayload({ name: null }))).toEqual(noName);
    expect(row(id).name).toBe("Named");
});

test("a proxy has to belong to the account, also for a type that does not use it", async () => {
    const unavailable = refused("Assigned proxy is unavailable for this monitor");
    write("INSERT INTO user (id, username) VALUES (77, 'other')");
    write("INSERT INTO proxy (id, user_id, protocol, host, port, auth) VALUES (77, 77, 'http', 'other.test', 80, 0)");
    const id = await add({ proxyId: 1 });
    for (const proxyId of [77, 999, "1", "77"]) {
        expect(await edit(id, { proxyId })).toEqual(unavailable);
        expect(await client.request("add", monitorPayload({ type: "manual", active: false, proxyId }))).toEqual(
            unavailable
        );
    }
    expect(row(id).proxy_id).toBe(1);

    // The form sends a stored proxy without showing it. It must not block the edit, but no request may use it.
    write(`UPDATE monitor SET proxy_id = 77 WHERE id = ${id}`);
    expect(await edit(id, { name: "Renamed", proxyId: 77 })).toEqual(saved(id));
    expect(await edit(id, { type: "http", url: "https://monitored.test" })).toEqual(unavailable);
});

test("a value that the server changes for a new type is saved without being sent", async () => {
    const id = await add({ timeout: 20.4, retryInterval: 90 });
    write(
        "CREATE TRIGGER no_retry BEFORE UPDATE OF retry_interval ON monitor BEGIN SELECT RAISE(ABORT, 'written'); END"
    );
    expect(await edit(id, { type: "ping" })).toEqual(saved(id));
    expect(row(id)).toMatchObject({ type: "ping", timeout: 20, retry_interval: 90 });
    write("DROP TRIGGER no_retry");
});

test("a new Docker host without TLS turns the stored option off", async () => {
    write(
        "INSERT INTO docker_host (id, user_id, name, docker_type, docker_daemon) VALUES (7, 1, 'TLS', 'tcp', 'https://docker.test')"
    );
    const id = await add({ type: "docker", docker_container: "container", docker_host: 7, ignoreTls: true });
    expect(row(id).ignore_tls).toBe(1);
    expect(await edit(id, { name: "Renamed" })).toEqual(saved(id));
    expect(row(id)).toMatchObject({ name: "Renamed", ignore_tls: 1 });
    expect(await edit(id, { docker_host: 1 })).toEqual(saved(id));
    expect(row(id)).toMatchObject({ docker_host: 1, ignore_tls: 0 });
});
