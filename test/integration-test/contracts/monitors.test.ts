import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

const added = { ok: true, msg: "successAdded", msgi18n: true };
const deleted = { ok: true, msg: "successDeleted", msgi18n: true };
const saved = { ok: true, msg: "Saved.", msgi18n: true };

async function add(values: Fields) {
    const reply = await client.request("add", monitorPayload({ type: "manual", active: false, ...values }));
    expect(reply).toEqual({ ...added, monitorID: expect.any(Number) });
    return number(record(reply).monitorID);
}

const countMonitors = () => server.row("SELECT count(*) AS monitors FROM monitor");

async function get(id: number) {
    const reply = record(await client.request("getMonitor", id));
    expect(reply).toEqual({ ok: true, monitor: expect.any(Object) });
    return record(reply.monitor);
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
afterEach(() => expect(server.repeatedReplies()).toEqual([]));

/** A different value for every field that the monitor form can send. `n` picks one of two sets. */
function everyField(n: 1 | 2) {
    const text = (name: string) => `${name}-${n}`;
    const flag = n === 1;
    return {
        type: n === 1 ? "http" : "keyword",
        name: text("name"),
        description: text("description"),
        parent: null,
        url: `https://monitored-${n}.test/`,
        wsIgnoreSecWebsocketAcceptHeader: flag,
        wsSubprotocol: text("ws-subprotocol"),
        method: n === 1 ? "POST" : "PUT",
        body: text("body"),
        headers: JSON.stringify({ "x-contract": text("header") }),
        hostname: `host-${n}.test`,
        port: 9000 + n,
        location: text("location"),
        protocol: n === 1 ? "TCP" : "UDP",
        subtype: n === 1 ? "ping" : "http",
        maxretries: 10 + n,
        timeout: 20 + n,
        interval: 1000 + n,
        retryInterval: 2000 + n,
        retryOnlyOnStatusCodeFailure: flag,
        keyword: text("keyword"),
        invertKeyword: flag,
        expiryNotification: flag,
        domainExpiryNotification: flag,
        ignoreTls: flag,
        upsideDown: flag,
        packetSize: 100 + n,
        maxredirects: 5 + n,
        accepted_statuscodes: n === 1 ? ["200-299", "301"] : ["404"],
        dns_resolve_type: n === 1 ? "AAAA" : "MX",
        dns_resolve_server: `192.0.2.${n}`,
        docker_container: text("container"),
        docker_host: n,
        proxyId: n,
        notificationIDList: { [n]: true },
        mqttTopic: text("mqtt-topic"),
        mqttSuccessMessage: text("mqtt-message"),
        mqttCheckType: n === 1 ? "json-query" : "keyword",
        mqttUsername: text("mqtt-user"),
        mqttPassword: text("mqtt-password"),
        mqttWebsocketPath: text("mqtt-path"),
        databaseConnectionString: text("connection"),
        databaseQuery: text("query"),
        authMethod: n === 1 ? "basic" : "bearer",
        authWorkstation: text("workstation"),
        authDomain: text("domain"),
        basic_auth_user: text("basic-user"),
        basic_auth_pass: text("basic-pass"),
        bearer_token: text("bearer"),
        oauth_client_id: text("oauth-id"),
        oauth_client_secret: text("oauth-secret"),
        oauth_token_url: `https://oauth-${n}.test/token`,
        oauth_scopes: text("oauth-scopes"),
        oauth_audience: text("oauth-audience"),
        oauth_auth_method: n === 1 ? "client_secret_basic" : "client_secret_post",
        tlsCa: text("tls-ca"),
        tlsCert: text("tls-cert"),
        tlsKey: text("tls-key"),
        grpcUrl: text("grpc-url"),
        grpcProtobuf: text("grpc-protobuf"),
        grpcMethod: text("grpc-method"),
        grpcServiceName: text("grpc-service"),
        grpcEnableTls: flag,
        grpcBody: text("grpc-body"),
        grpcMetadata: text("grpc-metadata"),
        radiusUsername: text("radius-user"),
        radiusPassword: text("radius-password"),
        radiusSecret: text("radius-secret"),
        radiusCalledStationId: text("radius-called"),
        radiusCallingStationId: text("radius-calling"),
        game: text("game"),
        gamedigGivenPortOnly: flag,
        gamedigToken: text("gamedig-token"),
        httpBodyEncoding: n === 1 ? "json" : "xml",
        jsonPath: text("json-path"),
        jsonPathOperator: n === 1 ? "==" : "contains",
        expectedValue: text("expected"),
        system_service_name: text("service"),
        kafkaProducerTopic: text("kafka-topic"),
        kafkaProducerBrokers: [`kafka-${n}.test:9092`],
        kafkaProducerSsl: flag,
        kafkaProducerAllowAutoTopicCreation: flag,
        kafkaProducerMessage: text("kafka-message"),
        kafkaProducerSaslOptions: { mechanism: "plain", username: text("kafka-user") },
        rabbitmqNodes: [`https://rabbit-${n}.test`],
        rabbitmqUsername: text("rabbit-user"),
        rabbitmqPassword: text("rabbit-password"),
        screenshot_delay: 300 + n,
        remote_browser: n,
        cacheBust: flag,
        snmpOid: `1.3.6.${n}`,
        snmpVersion: n === 1 ? "1" : "3",
        snmpV3Username: text("snmp-user"),
        smtpSecurity: n === 1 ? "secure" : "starttls",
        conditions: [{ type: "expression", variable: "record", operator: "equals", value: text("condition") }],
        ipFamily: n === 1 ? "ipv4" : "ipv6",
        expectedTlsAlert: n === 1 ? "none" : "bad_certificate",
        ping_numeric: flag,
        ping_count: 10 + n,
        ping_per_request_timeout: 30 + n,
        saveResponse: flag,
        saveErrorResponse: flag,
        responseMaxLength: 500 + n,
        pushToken: text("push-token"),
    };
}

describe("every monitor field", () => {
    // Fields that the server adds to what a client sent.
    const derived = {
        path: [expect.any(String)],
        pathName: expect.any(String),
        childrenIDs: [],
        weight: 2000,
        active: false,
        forceInactive: false,
        dns_last_result: null,
        tags: [],
        maintenance: false,
        includeSensitiveData: true,
    };
    let id: number;

    test("survives add and is returned by getMonitor and the list event", async () => {
        const fields = everyField(1);
        const { reply, before } = await client.exchange("add", monitorPayload({ active: false, ...fields }));
        id = number(record(reply).monitorID);
        const expected = { ...derived, ...fields, id, path: [fields.name], pathName: fields.name };
        expect(before).toEqual([{ event: "updateMonitorIntoList", args: [{ [id]: expected }] }]);
        expect(await get(id)).toEqual(expected);
        expect(server.query("SELECT * FROM monitor WHERE id = ?", id)).toMatchSnapshot(
            [{ created_date: expect.any(String) }],
            "row after add"
        );
        expect(server.query("SELECT * FROM monitor_notification WHERE monitor_id = ?", id)).toEqual([
            {
                id: expect.any(Number),
                monitor_id: id,
                notification_id: 1,
                last_notification_at: null,
                last_notification_attempt_at: null,
            },
        ]);
    });

    test("changes with editMonitor", async () => {
        const fields = everyField(2);
        const added = record(server.row("SELECT * FROM monitor WHERE id = ?", id));
        const { reply, before } = await client.exchange("editMonitor", { ...fields, id });
        expect(reply).toEqual({ ...saved, monitorID: id });
        const expected = {
            ...derived,
            ...fields,
            id,
            path: [fields.name],
            pathName: fields.name,
        };
        expect(before).toEqual([{ event: "updateMonitorIntoList", args: [{ [id]: expected }] }]);
        expect(await get(id)).toEqual(expected);
        expect(server.query("SELECT * FROM monitor WHERE id = ?", id)).toMatchSnapshot(
            [{ created_date: expect.any(String) }],
            "row after edit"
        );
        expect(server.query("SELECT notification_id FROM monitor_notification WHERE monitor_id = ?", id)).toEqual([
            { notification_id: 2 },
        ]);
        // A new column fails here until `everyField` has its form field and an edit stores it.
        const edited = record(server.row("SELECT * FROM monitor WHERE id = ?", id));
        expect(Object.keys(edited).filter((column) => Bun.deepEquals(edited[column], added[column]))).toEqual([
            "id",
            "active",
            "user_id",
            "weight",
            "created_date",
            "dns_last_result",
            "parent",
            "manual_status",
        ]);
    });

    test("can be cleared with editMonitor", async () => {
        const fields = everyField(2);
        const texts = Object.entries(fields).filter(
            ([name, value]) => typeof value === "string" && !["type", "name", "url", "snmpVersion"].includes(name)
        );
        const empty = Object.fromEntries(texts.map(([name]) => [name, ""]));
        const unset = { docker_host: null, remote_browser: null, proxyId: null, port: null };
        expect(await client.request("editMonitor", { ...fields, ...empty, ...unset, id })).toMatchObject({ ok: true });
        expect(await client.request("editMonitor", { ...fields, url: "", id })).toEqual({
            ok: false,
            msg: "Monitor URL must use HTTP or HTTPS",
        });
        expect(await get(id)).toMatchObject({ ...empty, ...unset });
    });

    test("is kept by a clone", async () => {
        const fields = everyField(1);
        const original = await add(fields);
        // The clone form sends what `getMonitor` returns without these.
        const notCloned = new Set([
            "id",
            "includeSensitiveData",
            "maintenance",
            "childrenIDs",
            "forceInactive",
            "path",
            "pathName",
            "tags",
        ]);
        const form = Object.fromEntries(Object.entries(await get(original)).filter(([name]) => !notCloned.has(name)));
        const reply = await client.request("add", { ...form, name: "Clone" });
        expect(reply).toEqual({ ...added, monitorID: expect.any(Number) });
        const clone = number(record(reply).monitorID);
        expect(await get(clone)).toMatchObject({ ...fields, name: "Clone" });
    });
});

test("a manual monitor changes its status with an edit, and keeps it when the edit has none", async () => {
    const id = await add({ type: "manual", manual_status: 1 });
    const stored = () => server.row("SELECT manual_status FROM monitor WHERE id = ?", id);
    const edit = async (values: Fields) => {
        const edited = monitorPayload({ id, type: "manual", active: false, ...values });
        expect(await client.request("editMonitor", edited)).toMatchObject({ ok: true });
    };
    await edit({ manual_status: 0 });
    expect(stored()).toEqual({ manual_status: 0 });
    // The form sends the status only after a click, because `getMonitor` does not return it.
    expect(await get(id)).not.toHaveProperty("manual_status");
    await edit({ name: "Renamed" });
    expect(stored()).toEqual({ manual_status: 0 });
    await edit({ manual_status: 1 });
    expect(stored()).toEqual({ manual_status: 1 });
});

test("the next check of a running manual monitor uses the edited status", async () => {
    const id = await add({ type: "manual", active: true, manual_status: 1, interval: 1 });
    const mark = client.mark();
    const edited = monitorPayload({ id, type: "manual", manual_status: 0, interval: 1 });
    expect(await client.request("editMonitor", edited)).toMatchObject({ ok: true });
    await client.next(mark, "heartbeat", ([beat]) => record(beat).monitorID === id && record(beat).status === 0);
    expect(await client.request("deleteMonitor", id, false)).toEqual(deleted);
});

test("an edit keeps the stored response limit when the client leaves it out", async () => {
    const id = await add({ responseMaxLength: 2048 });
    const { responseMaxLength: _, ...edited } = monitorPayload({ id, type: "manual", active: false });
    expect(await client.request("editMonitor", edited)).toMatchObject({ ok: true });
    expect(await get(id)).toMatchObject({ responseMaxLength: 2048 });
});

describe("monitor lifecycle", () => {
    test("getMonitorList sends every monitor to every session of the user", async () => {
        const id = await add({ name: "Listed" });
        const other = await server.connect();
        await other.login();
        const marks = [client.mark(), other.mark()] as const;
        expect(await client.request("getMonitorList")).toEqual({ ok: true });
        const [list] = await client.next(marks[0], "monitorList");
        expect((await other.next(marks[1], "monitorList"))[0]).toEqual(list);
        const stored = server.query("SELECT id, name FROM monitor");
        expect(Object.values(record(list)).map((monitor) => record(monitor).name)).toEqual(
            expect.arrayContaining(stored.map(({ name }) => name))
        );
        expect(Object.keys(record(list))).toHaveLength(stored.length);
        expect(record(record(list)[id])).toMatchObject({ id, name: "Listed", pathName: "Listed" });
        other.close();
    });

    test("add starts an active monitor; pause stops it and resume starts it again", async () => {
        let mark = client.mark();
        const id = await add({ type: "manual", active: true, manual_status: 1, interval: 1 });
        const isOwn = ([beat]: Array<unknown>) => record(beat).monitorID === id;
        await client.next(mark, "heartbeat", isOwn);

        mark = client.mark();
        expect(await client.request("pauseMonitor", id)).toEqual({ ok: true, msg: "successPaused", msgi18n: true });
        const [paused] = await client.next(mark, "updateMonitorIntoList");
        expect(record(record(paused)[id])).toMatchObject({ active: false });
        expect(server.row("SELECT active FROM monitor WHERE id = ?", id)).toEqual({ active: 0 });
        mark = client.mark();
        await Bun.sleep(1500);
        expect(client.since(mark, "heartbeat").filter(({ args }) => isOwn(args))).toEqual([]);

        expect(await client.request("resumeMonitor", id)).toEqual({ ok: true, msg: "successResumed", msgi18n: true });
        const [resumed] = await client.next(mark, "updateMonitorIntoList");
        expect(record(record(resumed)[id])).toMatchObject({ active: true });
        expect(server.row("SELECT active FROM monitor WHERE id = ?", id)).toEqual({ active: 1 });
        await client.next(mark, "heartbeat", isOwn);

        // Deleting a running monitor stops it: a later beat would refer to a monitor that is gone.
        expect(await client.request("deleteMonitor", id, false)).toEqual(deleted);
        mark = client.mark();
        await Bun.sleep(1500);
        expect(client.since(mark, "heartbeat").filter(({ args }) => isOwn(args))).toEqual([]);
        expect(server.query("SELECT * FROM heartbeat WHERE monitor_id = ?", id)).toEqual([]);
    });

    test("deleteMonitor removes the monitor and announces it, also without the second argument", async () => {
        for (const args of [[], [false]]) {
            const id = await add({ name: "Short lived" });
            const mark = client.mark();
            expect(await client.request("deleteMonitor", id, ...args)).toEqual(deleted);
            expect(await client.next(mark, "deleteMonitorFromList")).toEqual([id]);
            expect(server.query("SELECT * FROM monitor WHERE id = ?", id)).toEqual([]);
        }
    });

    test("groups build the path, refuse a cycle, and keep or delete their children", async () => {
        const root = await add({ name: "Root", type: "group" });
        const middle = await add({ name: "Middle", type: "group", parent: root });
        const leaf = await add({ name: "Leaf", parent: middle });

        const mark = client.mark();
        await client.request("getMonitorList");
        const list = record((await client.next(mark, "monitorList"))[0]);
        expect(record(list[leaf])).toMatchObject({
            parent: middle,
            path: ["Root", "Middle", "Leaf"],
            pathName: "Root / Middle / Leaf",
        });
        expect(record(list[root])).toMatchObject({ childrenIDs: [middle, leaf] });
        for (const id of [root, middle, leaf]) {
            expect(await get(id)).toEqual(record(list[id]));
        }

        // The form sends the path back when it saves. The server neither stores nor uses it.
        const row = server.row("SELECT * FROM monitor WHERE id = ?", leaf);
        const { reply, before } = await client.exchange("editMonitor", {
            ...(await get(leaf)),
            path: ["Other"],
            pathName: "Other",
        });
        expect(reply).toEqual({ ...saved, monitorID: leaf });
        expect(before).toEqual([{ event: "updateMonitorIntoList", args: [{ [leaf]: list[leaf] }] }]);
        expect(server.row("SELECT * FROM monitor WHERE id = ?", leaf)).toEqual(row);
        expect(await client.request("editMonitor", { ...(await get(root)), parent: leaf })).toEqual({
            ok: false,
            msg: "Invalid Monitor Group",
        });

        const unlinking = client.mark();
        expect(await client.request("deleteMonitor", middle, false)).toEqual(deleted);
        const [unlinked] = await client.next(unlinking, "updateMonitorIntoList");
        expect(record(record(unlinked)[leaf])).toMatchObject({ parent: null, pathName: "Leaf" });

        const nested = await add({ name: "Nested", type: "group", parent: root });
        const deepLeaf = await add({ name: "Deep leaf", parent: nested });
        const deleting = client.mark();
        expect(await client.request("deleteMonitor", root, true)).toEqual(deleted);
        await client.settle();
        expect(client.since(deleting, "deleteMonitorFromList").map(({ args: [id] }) => id)).toEqual([
            deepLeaf,
            nested,
            root,
        ]);
        expect(
            server.query("SELECT id FROM monitor WHERE id IN (?, ?, ?, ?) ORDER BY id", root, leaf, nested, deepLeaf)
        ).toEqual([{ id: leaf }]);
    });

    test("an edit moves a monitor into a group and out of it", async () => {
        const group = await add({ type: "group", name: "Folder" });
        const id = await add({ name: "Moved" });
        for (const parent of [group, null]) {
            const edited = monitorPayload({ id, name: "Moved", type: "manual", active: false, parent });
            expect(await client.request("editMonitor", edited)).toMatchObject({ ok: true });
            expect(await get(id)).toMatchObject({ parent });
            expect(await get(group)).toMatchObject({ childrenIDs: parent ? [id] : [] });
        }
    });

    test("changing a group into another type unlinks its children", async () => {
        const group = await add({ name: "Was a group", type: "group" });
        const child = await add({ name: "Child", parent: group });
        expect(
            await client.request("editMonitor", monitorPayload({ id: group, type: "manual", name: "Now manual" }))
        ).toEqual({ ...saved, monitorID: group });
        expect(server.row("SELECT parent FROM monitor WHERE id = ?", child)).toEqual({ parent: null });
    });

    test("invalid input is refused and not stored", async () => {
        const before = countMonitors();
        const rejected: Array<[string, unknown, string]> = [
            ["add", monitorPayload({ accepted_statuscodes: [200] }), "Accepted status codes are not all strings"],
            ["add", monitorPayload({ interval: 0 }), "Interval must be an integer between 1 and 2073600 seconds"],
            ["add", monitorPayload({ unknownField: 1 }), "Refusing to store unknown column monitor.unknownField"],
            ["editMonitor", monitorPayload({ id: 0 }), "Invalid monitor ID."],
        ];
        for (const [event, payload, msg] of rejected) {
            expect([event, await client.request(event, payload)]).toEqual([event, { ok: false, msg }]);
        }
        for (const event of ["resumeMonitor", "pauseMonitor"]) {
            expect(await client.request(event, 999_999)).toEqual({ ok: false, msg: "You do not own this monitor." });
        }
        expect(countMonitors()).toEqual(before);
    });

    test("a missing or deleted monitor is not found", async () => {
        const id = await add({ name: "gone" });
        expect(await client.request("deleteMonitor", id, false)).toEqual(deleted);
        for (const missing of [id, 999_999]) {
            expect(await client.request("getMonitor", missing)).toEqual({
                ok: false,
                msg: "monitorNotFound",
                msgi18n: true,
            });
        }
    });

    test("a monitor is not stored if its notification is gone", async () => {
        const name = "Partial";
        expect(
            await client.request("add", monitorPayload({ name, type: "manual", notificationIDList: { 999_999: true } }))
        ).toEqual({ ok: false, msg: "notification not found" });
        expect(server.query("SELECT name FROM monitor WHERE name = ?", name)).toEqual([]);
    });
});

const docker = (values: Fields) =>
    monitorPayload({ type: "docker", docker_container: "web", active: false, ...values });

async function saveHost(dockerType: string, dockerDaemon: string, id: number | null) {
    return number(record(await client.request("addDockerHost", { name: "Host", dockerType, dockerDaemon }, id)).id);
}

test("a Docker monitor ignores TLS errors only if its host used TLS when the monitor was saved", async () => {
    const plain = await add(docker({ docker_host: null, ignoreTls: true }));
    expect(await get(plain)).toMatchObject({ ignoreTls: false });

    for (const [type, address, isKept] of [
        ["tcp", "https://docker.test:2376", true],
        ["tcp", " https://docker.test:2376", true],
        ["tcp", "HTTPS://docker.test:2376", true],
        ["tcp", "ht\ttps://docker.test:2376", true],
        ["tcp", "https://docker.test:70000", false],
        ["tcp", "http://docker.test:2375", false],
        ["tcp", "tcp://docker.test:2375", false],
        ["socket", "/var/run/docker.sock", false],
        ["socket", "https://docker.test:2376", false],
    ] as const) {
        const host = await saveHost(type, address, null);
        const values = docker({ docker_host: host, ignoreTls: true });
        const id = await add(values);
        expect(await client.request("editMonitor", { ...values, id: plain })).toMatchObject({ ok: true });
        await saveHost("tcp", "https://docker.test:2376", host);
        for (const monitor of [id, plain]) {
            expect([type, address, (await get(monitor)).ignoreTls]).toEqual([type, address, isKept]);
        }

        expect(await client.request("editMonitor", { ...values, id: plain, ignoreTls: "false" })).toEqual({
            ok: false,
            msg: "ignoreTls must be true or false",
        });
        expect(await client.request("editMonitor", { ...values, id: plain, ignoreTls: false })).toMatchObject({
            ok: true,
        });
        expect(await get(plain)).toMatchObject({ ignoreTls: false });
    }
});

test("tags can be created, changed, put on a monitor and removed", async () => {
    const id = await add({ name: "Tagged" });
    const created = record(await client.request("addTag", { name: "team", color: "#111111" }));
    const tagID = number(record(created.tag).id);
    expect(created).toEqual({ ok: true, tag: { id: tagID, name: "team", color: "#111111" } });
    const changed = { id: tagID, name: "owner", color: "#222222" };
    expect(await client.request("editTag", changed)).toEqual({ ...saved, tag: changed });
    expect(await client.request("editTag", { ...changed, id: 999 })).toEqual({
        ok: false,
        msg: "tagNotFound",
        msgi18n: true,
    });
    expect(await client.request("getTags")).toEqual({ ok: true, tags: [changed] });

    const tag = { tag_id: tagID, monitor_id: id, name: "owner", color: "#222222" };
    // The server sends the updated monitor before it replies.
    const listed = () => record(record(client.since(0, "updateMonitorIntoList").at(-1)?.args[0])[id]).tags;
    expect(await client.request("addMonitorTag", tagID, id, "web")).toEqual(added);
    expect(listed()).toEqual([{ ...tag, value: "web" }]);
    expect(await client.request("editMonitorTag", tagID, id, "api")).toEqual({
        ok: true,
        msg: "successEdited",
        msgi18n: true,
    });
    expect(listed()).toEqual([{ ...tag, value: "api" }]);
    expect(await client.request("deleteMonitorTag", tagID, id, "api")).toEqual(deleted);
    expect(listed()).toEqual([]);

    await client.request("addMonitorTag", tagID, id, "last");
    expect(await client.request("deleteTag", tagID)).toEqual(deleted);
    expect(record(await get(id)).tags).toEqual([]);
    expect(server.query("SELECT * FROM monitor_tag")).toEqual([]);
});

test("checkDomain names the domain, or says why its expiry cannot be checked", async () => {
    const replies = [];
    for (const partial of [
        { type: "http", url: "https://status.example.co.uk/path" },
        { type: "port", hostname: "example.com" },
        { type: "http", url: "" },
        { type: "http", url: "http://service.internal" },
        { type: "manual" },
    ]) {
        replies.push(await client.request("checkDomain", partial));
    }
    expect(replies).toMatchSnapshot();
});
