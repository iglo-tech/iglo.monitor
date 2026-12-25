import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { ContractServer, number, record, string, until } from "./harness";
import type { Client, Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";
import type { OutboundRequest } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import { RecordingProxy } from "./recording-proxy";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

const DOWN = 0;
const UP = 1;
const PENDING = 2;
const time = expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({ env: { TZ: "Asia/Tokyo" } }));
});

afterAll(() => server?.dispose());
afterEach(() => expect(server.repeatedReplies()).toEqual([]));

async function add(values: Fields) {
    const reply = record(await client.request("add", monitorPayload({ interval: 3600, ...values })));
    expect(reply).toMatchObject({ ok: true });
    return number(reply.monitorID);
}

const push = (token: string, query = "", init?: RequestInit) => fetch(`${server.url}/api/push/${token}${query}`, init);

/** The next heartbeat of a monitor after `mark`. */
async function beat(mark: number, id: number) {
    const [heartbeat] = await client.next(mark, "heartbeat", ([value]) => record(value).monitorID === id);
    return record(heartbeat);
}

async function firstBeat(values: Fields) {
    const mark = client.mark();
    const id = await add(values);
    return { id, mark, heartbeat: await beat(mark, id) };
}

const target = (path: string) => `http://target.test${path}`;
/** Reads the response that a heartbeat stores. */
const read = ({ response }: Fields) => brotliDecompressSync(Buffer.from(string(response), "base64")).toString();
const beats = (id: number) => server.query("SELECT * FROM heartbeat WHERE monitor_id = ? ORDER BY id", id);

describe("the push route", () => {
    test("moves a monitor through pending, down and up, and sends each beat with its statistics", async () => {
        const id = await add({ type: "push", pushToken: "steps", maxretries: 1 });
        const steps: Array<[string, Fields]> = [
            ["?status=up&msg=fine&ping=12.5", { status: UP, msg: "fine", ping: 12.5, important: true, retries: 0 }],
            ["?status=down&msg=late", { status: PENDING, msg: "late", ping: null, important: false, retries: 1 }],
            ["?status=down", { status: DOWN, msg: "OK", ping: null, important: true, retries: 2 }],
            ["?status=anything", { status: DOWN, msg: "OK", ping: null, important: false, retries: 3 }],
            ["", { status: UP, msg: "OK", ping: null, important: true, retries: 0 }],
        ];
        const received = [];
        for (const [index, [query]] of steps.entries()) {
            const mark = client.mark();
            const response = await push("steps", query, { method: index % 2 ? "POST" : "GET" });
            expect([response.status, await response.json()]).toEqual([200, { ok: true }]);
            received.push(await beat(mark, id));
        }
        expect(received).toEqual(
            steps.map(([, expected], index) => ({
                monitorID: id,
                time,
                // The first beat has none.
                duration: index > 0 ? expect.any(Number) : undefined,
                ...expected,
            }))
        );
        expect(beats(id)).toEqual(
            steps.map(([, { important, ...expected }]) => ({
                id: expect.any(Number),
                monitor_id: id,
                time,
                end_time: time,
                duration: expect.any(Number),
                down_count: 0,
                response: null,
                ...expected,
                important: important ? 1 : 0,
            }))
        );
    });

    test("a login gets the current uptime, also after an earlier login and after a clear", async () => {
        const id = await add({ type: "push", pushToken: "login-stats" });
        const uptimeAtLogin = async () => {
            const other = await server.connect();
            await other.login();
            // The login reads the ID from the keys of the monitor list, so it is text here.
            const [, , uptime] = await other.next(
                0,
                "uptime",
                ([monitor, period]) => monitor === String(id) && period === "1y"
            );
            other.close();
            return uptime;
        };
        await push("login-stats");
        expect(await uptimeAtLogin()).toBe(1);
        await push("login-stats", "?status=down");
        expect(await uptimeAtLogin()).toBe(0.5);
        expect(await client.request("clearHeartbeats", id)).toMatchObject({ ok: true });
        expect(await uptimeAtLogin()).toBe(0);
    });

    test("sends uptime and average ping after a beat", async () => {
        const id = await add({ type: "push", pushToken: "stats" });
        const start = await client.settle();
        for (const query of ["?ping=10", "?ping=20", "?status=down", "?ping=30.126"]) {
            const mark = client.mark();
            await push("stats", query);
            // The answer and the events use different connections: the events can arrive after the answer.
            await client.next(mark, "uptime", ([monitor, period]) => monitor === id && period === "1y");
        }
        await client.settle();
        const expected = [
            [10, 1],
            [15, 1],
            [15, 2 / 3],
            [20.04, 0.75],
        ];
        expect(client.since(start, "avgPing", "uptime")).toEqual(
            expected.flatMap(([averagePing, uptime]) => [
                { event: "avgPing", args: [id, averagePing] },
                { event: "uptime", args: [id, 24, uptime] },
                { event: "uptime", args: [id, 720, uptime] },
                { event: "uptime", args: [id, "1y", uptime] },
            ])
        );
        const statistics = { up: 3, down: 1, ping_min: 10, ping_max: 30.126, extras: null };
        for (const table of ["stat_minutely", "stat_hourly", "stat_daily"]) {
            const rows = server.query(`SELECT * FROM ${table} WHERE monitor_id = ?`, id);
            // A minute can end between two pushes. The hour and the day are checked in full.
            if (rows.length === 1) {
                expect(rows).toEqual([
                    {
                        id: expect.any(Number),
                        monitor_id: id,
                        timestamp: expect.any(Number),
                        ping: expect.closeTo(20.042, 3),
                        ...statistics,
                    },
                ]);
            } else {
                expect(rows.reduce((sum, { up }) => sum + number(up), 0)).toBe(3);
            }
        }
    });

    test("refuses an unknown token, a paused monitor and an invalid ping", async () => {
        const id = await add({ type: "push", pushToken: "paused" });
        const invalidPing = "Invalid ping value. Must be between 0 and 100000000000 ms.";
        const refused: Array<[string, string, string]> = [
            ["unknown", "", "Monitor not found or not active."],
            ["paused", "?ping=-1", invalidPing],
            ["paused", "?ping=100000000001", invalidPing],
            ["paused", "?ping=fast", invalidPing],
        ];
        for (const [token, query, msg] of refused) {
            const response = await push(token, query);
            expect([query, response.status, await response.json()]).toEqual([query, 404, { ok: false, msg }]);
        }
        await client.request("pauseMonitor", id);
        expect(await (await push("paused")).json()).toEqual({ ok: false, msg: "Monitor not found or not active." });
        expect(beats(id)).toEqual([]);
    });

    test("an upside-down monitor swaps the reported status", async () => {
        const id = await add({ type: "push", pushToken: "swapped", upsideDown: true });
        await push("swapped", "?status=up");
        await push("swapped", "?status=down");
        expect(beats(id).map(({ status }) => status)).toEqual([DOWN, UP]);
    });

    test("a monitor that gets no push in its interval goes down by itself", async () => {
        const { id, heartbeat } = await firstBeat({ type: "push", pushToken: "silent", interval: 1 });
        expect(heartbeat).toMatchObject({ status: DOWN, msg: "No heartbeat in the time window", important: true });
        expect(await client.request("deleteMonitor", id, false)).toMatchObject({ ok: true });
    });
});

describe("history", () => {
    let id: number;

    beforeAll(async () => {
        id = await add({ type: "push", pushToken: "history" });
        for (const query of ["?ping=5&msg=first", "?ping=7&msg=second", "?status=down&msg=third"]) {
            await push("history", query);
        }
    });

    test("getMonitorBeats returns the stored rows of the period", async () => {
        const old = "2001-01-01 00:00:00.000";
        const database = new Database(server.databasePath);
        database.run("INSERT INTO heartbeat (monitor_id, status, msg, time) VALUES (?, 1, 'old', ?)", [id, old]);
        database.close();
        const rows = beats(id);
        expect(rows).toHaveLength(4);
        expect(await client.request("getMonitorBeats", id, 24)).toEqual({ ok: true, data: rows.slice(0, 3) });
        expect(await client.request("getMonitorBeats", id, null)).toEqual({ ok: false, msg: "Invalid period." });
    });

    test("important beats are counted and paged, newest first, for one monitor or all", async () => {
        expect(await client.request("monitorImportantHeartbeatListCount", id)).toEqual({ ok: true, count: 2 });
        const all = server.row("SELECT count(*) AS beats FROM heartbeat WHERE important = 1").beats;
        expect(await client.request("monitorImportantHeartbeatListCount", null)).toEqual({ ok: true, count: all });
        const page = record(await client.request("monitorImportantHeartbeatListPaged", id, 0, 25));
        expect(page).toEqual({
            ok: true,
            data: [
                {
                    monitorID: id,
                    status: DOWN,
                    time,
                    msg: "third",
                    ping: null,
                    important: 1,
                    duration: expect.any(Number),
                    retries: 0,
                    response: null,
                },
                expect.objectContaining({ status: UP, msg: "first", ping: 5, retries: 0 }),
            ],
        });
        expect(await client.request("monitorImportantHeartbeatListPaged", id, 1, 1)).toEqual({
            ok: true,
            data: [expect.objectContaining({ msg: "first" })],
        });
    });

    test("chart data comes in minutes, hours or days, depending on the period", async () => {
        for (const [period, seconds] of [
            [24, 60],
            [720, 3600],
            [8760, 86_400],
        ] as const) {
            const { ok, data } = record(await client.request("getMonitorChartData", id, period));
            if (!Array.isArray(data)) {
                throw new TypeError("Chart data is not an array");
            }
            expect(ok).toBe(true);
            const points = data.map(record);
            expect(points.every(({ timestamp }) => number(timestamp) % seconds === 0)).toBe(true);
            expect(points.reduce((sum, { up }) => sum + number(up), 0)).toBe(2);
            expect(points.at(-1)).toEqual({
                up: expect.any(Number),
                down: expect.any(Number),
                avgPing: expect.any(Number),
                minPing: expect.any(Number),
                maxPing: expect.any(Number),
                timestamp: expect.any(Number),
            });
        }
        expect(await client.request("getMonitorChartData", id, null)).toEqual({ ok: false, msg: "Invalid period." });
        for (const period of [3, 6, 168, "168", "8760"]) {
            expect(await client.request("getMonitorChartData", id, period)).toMatchObject({ ok: true });
        }
        for (const period of [0, -1, 8761, "8761", "", "day"]) {
            expect(await client.request("getMonitorChartData", id, period)).toEqual({
                ok: false,
                msg: "The period must be more than 0 and at most 8760 hours.",
            });
        }
        expect(await client.request("getMonitorChartData", 999_999, 24)).toEqual({
            ok: false,
            msg: "You do not own this monitor.",
        });
    });

    test("survives a restart and is sent again after login", async () => {
        const stored = beats(id);
        await server.restart();
        client = await server.connect();
        const mark = client.mark();
        await client.login();
        // Here the ID is a string. In the events after a beat, it is a number.
        const isOwn = ([monitorID]: Array<unknown>) => monitorID === String(id);
        const [, list, overwrite] = await client.next(mark, "heartbeatList", isOwn);
        expect(overwrite).toBe(false);
        expect(list).toEqual(
            [stored[3], ...stored.slice(0, 3)].map((row) => ({
                monitorID: id,
                status: row.status,
                time: row.time,
                msg: row.msg,
                ping: row.ping,
                important: row.important,
                duration: row.duration,
                retries: row.retries,
                response: null,
            }))
        );
        expect(await client.next(mark, "avgPing", isOwn)).toEqual([String(id), 6]);
        expect(await client.next(mark, "uptime", isOwn)).toEqual([String(id), 24, expect.closeTo(2 / 3, 6)]);
    });

    test("clearing events, one monitor, and everything", async () => {
        expect(await client.request("clearEvents", id)).toEqual({ ok: true });
        expect(beats(id).map(({ msg, important }) => [msg, important])).toEqual(
            Array.from({ length: 4 }, () => ["", 0])
        );

        const other = await add({ type: "push", pushToken: "other" });
        await push("other");
        const mark = client.mark();
        expect(await client.request("clearHeartbeats", id)).toEqual({ ok: true });
        expect(await client.next(mark, "heartbeatList")).toEqual([id, [], true]);
        const tables = ["heartbeat", "stat_minutely", "stat_hourly", "stat_daily"];
        for (const table of tables) {
            expect(server.query(`SELECT id FROM ${table} WHERE monitor_id = ?`, id)).toEqual([]);
            expect(server.query(`SELECT id FROM ${table} WHERE monitor_id = ?`, other)).toHaveLength(1);
        }
        expect(await client.request("clearHeartbeats", 999_999)).toEqual({
            ok: false,
            msg: "You do not own this monitor.",
        });

        expect(await client.request("clearStatistics")).toEqual({ ok: true });
        for (const table of tables) {
            expect(server.query(`SELECT id FROM ${table} WHERE monitor_id = ?`, other)).toEqual([]);
        }
        // Statistics start from zero, not from what the server had in memory.
        const next = client.mark();
        await push("other", "?status=down");
        expect(await client.next(next, "uptime", ([monitorID]) => monitorID === other)).toEqual([other, 24, 0]);
    });
});

describe("HTTP monitors", () => {
    let requests: Array<OutboundRequest>;
    const tokens = () => requests.filter(({ url }) => url === target("/token")).length;

    beforeAll(() => {
        server.outbound.respond = ({ url, headers }) => {
            const { pathname } = new URL(url);
            if (pathname === "/token") {
                return Response.json({ access_token: `issued-${tokens()}`, token_type: "Bearer", expires_in: 3600 });
            }
            if (pathname === "/protected") {
                // Refuses the first token, as a service does that has revoked it.
                return new Response("", { status: headers.authorization === "Bearer issued-2" ? 200 : 401 });
            }
            if (pathname === "/redirect") {
                return Response.redirect(target("/page"), 302);
            }
            if (pathname === "/broken") {
                return new Response("the database is gone", { status: 500 });
            }
            return Response.json({ state: "ready", count: 3 });
        };
        requests = server.outbound.requests;
    });

    test("send what the monitor describes", async () => {
        const auth = { basic_auth_user: "user", basic_auth_pass: "pass" };
        const oauth = {
            oauth_client_id: "client",
            oauth_client_secret: "secret",
            oauth_token_url: target("/token"),
            oauth_scopes: "read write",
            oauth_audience: "api",
        };
        const cases: Array<Fields> = [
            {},
            { method: "POST", body: '{"a": 1}', httpBodyEncoding: "json", headers: '{"x-contract": "yes"}' },
            { method: "POST", body: '{"a": 1}', headers: '{"Content-Type": "application/vnd.api+json"}' },
            { method: "PUT", body: "a=1&b=2", httpBodyEncoding: "form", authMethod: "basic", ...auth },
            { method: "PATCH", body: "<a/>", httpBodyEncoding: "xml", authMethod: "bearer", bearer_token: "token" },
            { method: "HEAD", authMethod: "oauth2-cc", oauth_auth_method: "client_secret_basic", ...oauth },
            { url: target("/protected"), authMethod: "oauth2-cc", oauth_auth_method: "client_secret_post", ...oauth },
            { url: target("/redirect"), maxredirects: 1 },
        ];
        const sent = [];
        for (const values of cases) {
            requests.length = 0;
            const { heartbeat } = await firstBeat({ type: "http", url: target("/page"), ...values });
            expect(heartbeat).toMatchObject({ status: UP, msg: "200 - OK", ping: expect.any(Number) });
            sent.push(requests.map((request) => ({ ...request, headers: contractHeaders(request) })));
        }
        expect(sent).toMatchSnapshot();
    });

    test("add a different parameter to each request when cache busting is on", async () => {
        requests.length = 0;
        await firstBeat({ type: "http", url: target("/page?a=1"), cacheBust: true });
        const { searchParams } = new URL(requests[0].url);
        expect([...searchParams.keys()]).toEqual(["a", "iglo_monitor_cachebuster"]);
        expect(searchParams.get("iglo_monitor_cachebuster")).toMatch(/^[a-z0-9]{5,}$/);
    });

    test("judge the answer by status, keyword and JSON query", async () => {
        const json = { type: "json-query", jsonPath: "count", expectedValue: "3" };
        const cases: Array<[Fields, number, string]> = [
            [{ type: "http", url: target("/broken") }, DOWN, "Request failed with status code 500"],
            [
                { type: "http", url: target("/broken"), accepted_statuscodes: ["500-599"] },
                UP,
                "500 - Internal Server Error",
            ],
            [{ type: "http", url: target("/broken"), upsideDown: true }, UP, "Request failed with status code 500"],
            [{ type: "http", upsideDown: true }, DOWN, "Flip UP to DOWN"],
            [{ type: "http", url: target("/broken"), maxretries: 2 }, PENDING, "Request failed with status code 500"],
            [{ type: "keyword", keyword: "ready" }, UP, "200 - OK, keyword is found"],
            [
                { type: "keyword", keyword: "ready", invertKeyword: true },
                DOWN,
                '200 - OK, but keyword is present in [{"state":"ready","count":3}]',
            ],
            [
                { type: "keyword", keyword: "absent" },
                DOWN,
                '200 - OK, but keyword is not in [{"state":"ready","count":3}]',
            ],
            [{ ...json, jsonPathOperator: "==" }, UP, "JSON query passes (comparing 3 == 3)"],
            [{ ...json, jsonPathOperator: ">" }, DOWN, "JSON query does not pass (comparing 3 > 3)"],
        ];
        for (const [values, status, msg] of cases) {
            const { heartbeat } = await firstBeat({ url: target("/page"), ...values });
            expect([values, heartbeat.status, heartbeat.msg]).toEqual([values, status, msg]);
        }
    });

    test("store the response of a failure, and of a success when asked, compressed and shortened", async () => {
        const failed = await firstBeat({ type: "http", url: target("/broken"), responseMaxLength: 7 });
        expect(read(failed.heartbeat)).toBe("the dat... (truncated)");
        expect(beats(failed.id)).toMatchObject([{ response: failed.heartbeat.response }]);
        const succeeded = await firstBeat({ type: "http", url: target("/page"), saveResponse: true });
        expect(read(succeeded.heartbeat)).toBe('{"state":"ready","count":3}');
        const silent = await firstBeat({ type: "http", url: target("/broken"), saveErrorResponse: false });
        expect(silent.heartbeat).not.toHaveProperty("response");
        expect(beats(silent.id)).toMatchObject([{ response: null }]);
    });

    test("report the certificate and the expiry of the domain", async () => {
        const expiry = new Date(Date.now() + 100.5 * 86_400_000);
        server.outbound.respond = ({ url }) => {
            if (url === "https://data.iana.org/rdap/dns.json") {
                return Response.json({ services: [[["com"], ["https://rdap.test/"]]] });
            }
            if (url === "https://rdap.test/domain/example.com") {
                return Response.json({ events: [{ eventAction: "expiration", eventDate: expiry.toISOString() }] });
            }
            return new Response("ok");
        };
        const domain = await firstBeat({
            type: "http",
            url: "http://www.example.com/",
            domainExpiryNotification: true,
        });
        expect(await client.next(domain.mark, "domainInfo")).toEqual([domain.id, 100, expiry.toISOString()]);
        expect(server.query("SELECT domain, last_expiry_notification_sent FROM domain_expiry")).toEqual([
            { domain: "example.com", last_expiry_notification_sent: null },
        ]);

        const secure = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            tls: stubCertificate,
            fetch: () => new Response("ok"),
        });
        const url = `https://localhost:${secure.port}/`;
        const { id, mark } = await firstBeat({ type: "http", url, ignoreTls: true, expiryNotification: true });
        const [monitorID, json] = await client.next(mark, "certInfo");
        expect(monitorID).toBe(id);
        const stored = string(json);
        const info = record(JSON.parse(stored));
        expect(info).toMatchSnapshot({
            certInfo: { daysRemaining: expect.any(Number), pubkey: expect.any(Object), raw: expect.any(Object) },
        });
        expect(server.query("SELECT monitor_id, info_json FROM monitor_tls_info")).toEqual([
            { monitor_id: id, info_json: stored },
        ]);
        await secure.stop(true);
    });
});

const answerBehindProxy = ({ url }: Request) =>
    url.endsWith("/token")
        ? Response.json({ access_token: "token", token_type: "Bearer" })
        : new Response("ok", { headers: { Connection: "close" } });

test.each(["http", "https"] as const)("a check through an %s proxy sends all its requests there", async (protocol) => {
    const secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: answerBehindProxy });
    const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answerBehindProxy });
    const proxy = new RecordingProxy(protocol, { secure, plain });
    const login = { auth: true, username: "user", password: "proxy-password", active: true };
    const values = { protocol, host: "127.0.0.1", port: await proxy.listen(), ...login };
    const { id: proxyId } = record(await client.request("addProxy", values, null));
    server.outbound.requests.length = 0;

    const { heartbeat, mark, id } = await firstBeat({
        url: "https://behind-proxy.test/",
        proxyId,
        expiryNotification: true,
        authMethod: "oauth2-cc",
        oauth_token_url: "http://token.test/token",
        oauth_auth_method: "client_secret_basic",
        oauth_client_id: "id",
        oauth_client_secret: "secret",
    });
    expect(heartbeat).toMatchObject({ status: UP, msg: "200 - OK" });
    await client.next(mark, "certInfo", ([monitorID]) => monitorID === id);
    const page = "CONNECT behind-proxy.test:443 true";
    expect(proxy.requests).toEqual(["POST http://token.test/token true", page, page]);
    expect(server.outbound.requests).toEqual([]);
    proxy.stop();
    await Promise.all([secure.stop(true), plain.stop(true)]);
});

test("an HTTPS monitor is down if the certificate of its site is not valid", async () => {
    const fixtures = path.join(import.meta.dirname, "fixtures");
    const trusted = path.join(fixtures, "proxy-name.crt");
    const forLocalhost = {
        cert: fs.readFileSync(trusted, "utf8"),
        key: fs.readFileSync(path.join(fixtures, "proxy-name.key"), "utf8"),
    };
    // The other tests here run without certificate checks.
    const env = { NODE_TLS_REJECT_UNAUTHORIZED: "1", NODE_EXTRA_CA_CERTS: trusted };
    const strict = await ContractServer.startWithAdmin({ env });
    await strict.server.during(async () => {
        const site = { hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") };
        const valid = Bun.serve({ ...site, tls: forLocalhost });
        const untrusted = Bun.serve({ ...site, tls: stubCertificate });
        try {
            const cases: Array<[string, Fields, number, RegExp]> = [
                [`https://localhost:${valid.port}/`, {}, UP, /^200 - OK$/],
                [`https://127.0.0.1:${valid.port}/`, {}, DOWN, /altname|certificate/i],
                [`https://localhost:${untrusted.port}/`, {}, DOWN, /certificate/i],
                [`https://localhost:${untrusted.port}/`, { ignoreTls: true }, UP, /^200 - OK$/],
            ];
            for (const [url, values, status, msg] of cases) {
                const mark = strict.client.mark();
                const payload = monitorPayload({ interval: 3600, url, ...values });
                const id = record(await strict.client.request("add", payload)).monitorID;
                const isOwn = ([value]: Array<unknown>) => record(value).monitorID === id;
                const [heartbeat] = await strict.client.next(mark, "heartbeat", isOwn);
                expect([url, record(heartbeat)]).toMatchObject([url, { status, msg: expect.stringMatching(msg) }]);
            }
        } finally {
            await Promise.all([valid.stop(true), untrusted.stop(true)]);
        }
    });
});

test("a group reports the worst state of its active children", async () => {
    // Its first check must end before the others, or its result is taken for one of them.
    const { id: group } = await firstBeat({ type: "group", name: "Group" });
    await firstBeat({ type: "manual", name: "Good", manual_status: UP, parent: group });
    const states: Array<[Fields | null, number, string]> = [
        [null, UP, "All children up and running"],
        [{ name: "Waiting", manual_status: PENDING }, PENDING, "Pending child monitors: Waiting"],
        [{ name: "Bad", manual_status: DOWN }, DOWN, "Child monitors down: Bad; pending: Waiting"],
    ];
    for (const [child, status, msg] of states) {
        if (child) {
            const { id } = await firstBeat({ type: "manual", parent: null, ...child });
            const database = new Database(server.databasePath);
            database.run("UPDATE monitor SET parent = ? WHERE id = ?", [group, id]);
            database.close();
        }
        const mark = client.mark();
        await client.request("resumeMonitor", group);
        expect(await beat(mark, group)).toMatchObject({ status, msg });
    }
});

test("a Docker monitor reads the container state from its daemon", async () => {
    const host = { name: "Host", dockerType: "tcp", dockerDaemon: "tcp://docker.test:2375" };
    const reply = record(await client.request("addDockerHost", host, null));
    server.outbound.requests.length = 0;
    server.outbound.respond = () => Response.json({ State: { Running: true, Health: { Status: "healthy" } } });
    const { heartbeat } = await firstBeat({ type: "docker", docker_container: "web", docker_host: reply.id });
    expect(heartbeat).toMatchObject({ status: UP, msg: "healthy" });
    expect(server.outbound.requests.map(({ url }) => url)).toEqual(["http://docker.test:2375/containers/web/json"]);
});

test("a monitor's notification times are stored, and a failed delivery does not count as sent", async () => {
    const hook = { type: "webhook", webhookContentType: "json", isDefault: false };
    const ids = [];
    for (const name of ["good", "bad"]) {
        const url = `https://${name}.test/`;
        ids.push(number(record(await client.request("addNotification", { ...hook, name, webhookURL: url }, null)).id));
    }
    server.outbound.respond = ({ url }) => new Response("", { status: url === "https://bad.test/" ? 500 : 200 });
    const id = await add({
        type: "push",
        pushToken: "notified",
        notificationIDList: Object.fromEntries(ids.map((notification) => [notification, true])),
    });
    const timing = () =>
        server.query(
            `SELECT last_notification_at AS sent, last_notification_attempt_at AS attempted
             FROM monitor_notification WHERE monitor_id = ? ORDER BY notification_id`,
            id
        );
    await push("notified");
    expect(timing()).toEqual([
        { sent: null, attempted: null },
        { sent: null, attempted: null },
    ]);
    await push("notified", "?status=down");
    await until(() => timing()[1]?.attempted, "both notifications to be attempted");
    const attempted = beats(id)[1].time;
    expect(timing()).toEqual([
        { sent: time, attempted },
        { sent: null, attempted },
    ]);
});

function contractHeaders({ headers }: OutboundRequest) {
    const transport = new Set(["accept-encoding", "connection", "host", "proxy-connection", "content-length"]);
    return Object.fromEntries(
        Object.entries(headers)
            .filter(([name]) => !transport.has(name))
            .map(([name, value]) => [name, value.replace(/^(iglo\.monitor|Bun)\/\d\S+/, "$1/<version>")])
    );
}
