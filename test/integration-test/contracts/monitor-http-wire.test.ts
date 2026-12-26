/** What the HTTP monitor sends, and what it says about TLS, a proxy and a target that does not answer well. */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import {
    checkBeat,
    checkOnce,
    checkStored,
    eventually,
    PATIENT,
    refusedPort,
    StandIn,
    UP,
    within,
    withoutTime,
} from "./monitor-checks";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import { RecordingProxy } from "./recording-proxy";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

interface Sent {
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: string;
}

const sent: Array<Sent> = [];
/** The tokens that were asked for, as the `Authorization` header and the form that was sent. */
const tokenRequests: Array<[string | null, string]> = [];
let lifetime: number | undefined;
/** `/guarded` refuses every token up to this number. */
let refusedTokens = 0;

const shownHeaders = ["accept", "authorization", "content-type", "cookie", "x-own"];

const answer = async (request: Request) => {
    const { pathname, search } = new URL(request.url);
    const body = await request.text();
    if (pathname === "/token") {
        tokenRequests.push([request.headers.get("authorization"), body]);
        return Response.json({
            access_token: `token-${tokenRequests.length}`,
            token_type: "Bearer",
            ...(lifetime !== undefined && { expires_in: lifetime }),
        });
    }
    const headers = Object.fromEntries(
        shownHeaders.flatMap((name) => {
            const value = request.headers.get(name);
            return value === null ? [] : [[name, value]];
        })
    );
    sent.push({ method: request.method, path: pathname + search, headers, body });
    if (pathname === "/guarded") {
        const token = Number(request.headers.get("authorization")?.split("token-")[1] ?? 0);
        return new Response("", { status: token > refusedTokens ? 200 : 401 });
    }
    if (pathname === "/endless") {
        return new Response(new ReadableStream({ start: (stream) => stream.enqueue("a") }));
    }
    const moved = /^\/(moved|away)\/(\d{3})$/.exec(pathname);
    if (moved) {
        const [, how, status] = moved;
        const location = how === "moved" ? "/page" : `http://127.0.0.1:${elsewhere.port}/page`;
        return new Response(null, { status: Number(status), headers: { location } });
    }
    if (pathname === "/created") {
        return new Response("made", { status: 201 });
    }
    if (pathname === "/long-error") {
        return new Response("e".repeat(3000), { status: 503 });
    }
    return new Response("ready");
};

const plain = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
const secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: answer });
/** Another origin: the same host on another port. */
const elsewhere = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
const url = (path: string) => `http://127.0.0.1:${plain.port}${path}`;
const secureUrl = (path: string) => `https://127.0.0.1:${secure.port}${path}`;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({
        // The harness otherwise trusts every certificate.
        env: { NODE_TLS_REJECT_UNAUTHORIZED: "1" },
    }));
});

afterAll(async () => {
    await server?.dispose();
    await plain.stop(true);
    await secure.stop(true);
    await elsewhere.stop(true);
});

const monitor = (values: Fields) => ({ type: "http", url: url("/page"), timeout: PATIENT, ...values });
const check = (values: Fields) => checkOnce(client, monitor(values));

test.each<[string, Fields]>([
    ["nothing set", {}],
    ["a JSON body", { method: "POST", body: '{\n  "a": [1, 2]\n}', httpBodyEncoding: "json" }],
    ["a JSON body without an encoding", { method: "POST", body: '{"a": 1}', httpBodyEncoding: null }],
    ["a form body", { method: "POST", body: "a=1&b=two+words", httpBodyEncoding: "form" }],
    ["an XML body", { method: "PUT", body: "<a>1</a>", httpBodyEncoding: "xml" }],
    ["a body of spaces", { method: "POST", body: "  ", httpBodyEncoding: "form" }],
    ["a JSON body that is false", { method: "POST", body: "false", httpBodyEncoding: "json" }],
    ["a JSON body that is zero", { method: "POST", body: "0", httpBodyEncoding: "json" }],
    ["a JSON body that is a string", { method: "POST", body: '"text"', httpBodyEncoding: "json" }],
    ["a body for GET", { method: "GET", body: '{"a": 1}', httpBodyEncoding: "json" }],
    ["a HEAD request", { method: "HEAD" }],
    [
        "own headers that replace ours",
        {
            method: "POST",
            body: "{}",
            headers: '{"Content-Type": "text/plain", "Accept": "text/plain", "X-Own": "yes"}',
        },
    ],
    ["a basic login", { authMethod: "basic", basic_auth_user: "user", basic_auth_pass: "p:ss" }],
    ["a basic login without a password", { authMethod: "basic", basic_auth_user: "user", basic_auth_pass: null }],
    ["a bearer token", { authMethod: "bearer", bearer_token: "abc.def" }],
    ["a login that is not selected", { authMethod: "", basic_auth_user: "user", basic_auth_pass: "pass" }],
])("the request with %s", async (_name, values) => {
    sent.length = 0;
    const result = await check(values);
    expect({ result, sent }).toMatchSnapshot();
});

test.each([301, 302, 303, 307, 308])("a POST that is redirected with %d", async (status) => {
    sent.length = 0;
    const result = await check({
        url: url(`/moved/${status}`),
        method: "POST",
        body: '{"a": 1}',
        httpBodyEncoding: "json",
        maxredirects: 1,
    });
    expect({ result, sent }).toMatchSnapshot();
});

test.each<[string, Fields]>([
    ["a basic login and a cookie", { authMethod: "basic", basic_auth_user: "user", basic_auth_pass: "pass" }],
    ["a bearer token and a cookie", { authMethod: "bearer", bearer_token: "abc.def" }],
])("a redirect to another origin after %s", async (_name, values) => {
    sent.length = 0;
    const result = await check({
        url: url("/away/302"),
        headers: '{"Cookie": "a=1", "X-Own": "yes"}',
        maxredirects: 1,
        ...values,
    });
    expect({ result, sent }).toMatchSnapshot();
});

test("a cache buster is added to the address, with another value each time", async () => {
    sent.length = 0;
    const values = { url: url("/page?a=1"), cacheBust: true };
    await check(values);
    await check(values);
    const paths = sent.map(({ path }) => path);
    const busted = expect.stringMatching(/^\/page\?a=1&iglo_monitor_cachebuster=[\da-z]+$/);
    expect(paths).toEqual([busted, busted]);
    expect(paths[1]).not.toBe(paths[0]);
});

test.each<[string, Fields]>([
    ["a status that is not accepted", { url: url("/created"), accepted_statuscodes: ["200"] }],
    ["a status that is accepted", { url: url("/created"), accepted_statuscodes: ["201"] }],
    ["a port that is closed", { url: `http://127.0.0.1:${refusedPort()}/` }],
    ["a certificate that nobody trusts", { url: secureUrl("/page") }],
    ["a certificate that nobody trusts and is accepted", { url: secureUrl("/page"), ignoreTls: true }],
    ["a keyword that is inverted and found", { type: "keyword", keyword: "ready", invertKeyword: true }],
    ["a keyword that is inverted and missing", { type: "keyword", keyword: "absent", invertKeyword: true }],
    ["a server error", { url: url("/long-error") }],
    ["upside down and up", { upsideDown: true }],
    ["upside down and down", { upsideDown: true, url: url("/created"), accepted_statuscodes: ["200"] }],
])("%s", async (_name, values) => {
    const { status, msg, ping } = await checkBeat(client, monitor(values));
    const shown = msg.replaceAll(String(refusedPort()), "<port>").replaceAll(String(secure.port), "<port>");
    expect({ status, msg: shown, hasPing: ping !== null }).toMatchSnapshot();
});

test.each<[string, Record<string, string>]>([
    ["headers that are not JSON", { headers: "{open" }],
    ["an address that is none", { url: "not an address" }],
])("stored %s", async (_name, columns) => {
    const { status, msg } = await checkStored(server, client, monitor({}), columns);
    expect({ status, msg }).toMatchSnapshot();
});

test("a server that never sends an answer is down at the time limit", async () => {
    using silent = new StandIn();
    const result = await within(8, () => check({ url: `http://127.0.0.1:${silent.port}/`, timeout: 2 }));
    expect({ status: result.status, msg: withoutTime(result.msg) }).toMatchSnapshot();
    expect(await silent.allClosed()).toBe(true);
});

async function add(values: Fields) {
    const payload = monitorPayload(monitor({ interval: 1, ...values }));
    const reply = record(await client.request("add", payload));
    expect(reply.ok).toBe(true);
    return number(reply.monitorID);
}

const beats = (id: number) =>
    server.query("SELECT status, msg, response FROM heartbeat WHERE monitor_id = ? ORDER BY id", id);

test("a pause while the body of the answer arrives ends the check without a result", async () => {
    sent.length = 0;
    const id = await add({ url: url("/endless"), timeout: 60, interval: 3600 });
    await until(() => sent.length > 0, "the request");
    expect(await eventually(() => plain.pendingRequests === 1)).toBe(true);
    expect(record(await within(5, () => client.request("pauseMonitor", id))).ok).toBe(true);
    expect(await eventually(() => plain.pendingRequests === 0)).toBe(true);
    expect(beats(id)).toEqual([]);
    await client.request("deleteMonitor", id, false);
});

const oauth = (values: Fields = {}) => ({
    url: url("/guarded"),
    authMethod: "oauth2-cc",
    oauth_auth_method: "client_secret_basic",
    oauth_token_url: url("/token"),
    oauth_client_id: "client",
    oauth_client_secret: "secret",
    ...values,
});

/** The tokens of the first requests that a monitor made, after `count` of them. */
async function tokensSent(values: Fields, count: number) {
    tokenRequests.length = 0;
    sent.length = 0;
    const id = await add(oauth(values));
    await until(() => beats(id).length >= count, "the checks", 30_000);
    await client.request("pauseMonitor", id);
    const statuses = beats(id)
        .slice(0, count)
        .map(({ status, msg }) => [status, msg]);
    await client.request("deleteMonitor", id, false);
    return { statuses, authorizations: sent.slice(0, count + 1).map(({ headers }) => headers.authorization) };
}

describe("OAuth client credentials", () => {
    test.each<[string, Fields]>([
        ["the secret in a header", {}],
        ["the secret in the form", { oauth_auth_method: "client_secret_post" }],
        ["scopes and an audience", { oauth_scopes: "a b", oauth_audience: "shop" }],
    ])("the token request with %s", async (_name, values) => {
        tokenRequests.length = 0;
        lifetime = 3600;
        refusedTokens = 0;
        expect(await check(oauth(values))).toEqual({ status: UP, msg: "200 - OK" });
        expect(tokenRequests).toMatchSnapshot();
    });

    test.each([
        ["lives long", 3600],
        ["does not say when it ends", undefined],
    ])("a token that %s is used for the next check", async (_name, expiresIn) => {
        lifetime = expiresIn;
        refusedTokens = 0;
        const { statuses, authorizations } = await tokensSent({}, 2);
        expect(statuses).toEqual([
            [UP, "200 - OK"],
            [UP, "200 - OK"],
        ]);
        expect(authorizations.slice(0, 2)).toEqual(["Bearer token-1", "Bearer token-1"]);
        expect(tokenRequests).toHaveLength(1);
    });

    test("a token that has ended is asked for again", async () => {
        lifetime = 0;
        refusedTokens = 0;
        const { statuses, authorizations } = await tokensSent({}, 2);
        expect(statuses).toEqual([
            [UP, "200 - OK"],
            [UP, "200 - OK"],
        ]);
        expect(authorizations.slice(0, 2)).toEqual(["Bearer token-1", "Bearer token-2"]);
    });

    test("a target that refuses a token gets a new one, once", async () => {
        lifetime = 3600;
        refusedTokens = 1;
        const { statuses, authorizations } = await tokensSent({}, 1);
        expect(statuses).toEqual([[UP, "200 - OK"]]);
        expect(authorizations.slice(0, 2)).toEqual(["Bearer token-1", "Bearer token-2"]);

        refusedTokens = 1000;
        tokenRequests.length = 0;
        sent.length = 0;
        const result = await check(oauth());
        expect(result).toMatchSnapshot();
        expect([sent.length, tokenRequests.length]).toEqual([2, 2]);
    });
});

describe("through a proxy", () => {
    let proxy: RecordingProxy;
    let proxyId: number;

    beforeAll(async () => {
        proxy = new RecordingProxy("http", { secure, plain });
        const port = await proxy.listen();
        const definition = {
            protocol: "http",
            host: "127.0.0.1",
            port,
            auth: true,
            username: "user",
            password: "proxy-password",
            active: true,
            default: false,
            applyExisting: false,
        };
        proxyId = number(record(await client.request("addProxy", definition, null)).id);
    });

    afterAll(() => proxy?.stop());

    test("the token request takes the proxy too", async () => {
        proxy.requests.length = 0;
        proxy.answers = [];
        tokenRequests.length = 0;
        lifetime = 3600;
        // The proxy of the test passes no headers on, so the target cannot be one that asks for the token.
        const result = await check({
            ...oauth({ url: "http://target.test/page", oauth_token_url: "http://token.test/token" }),
            proxyId,
        });
        const requests = proxy.requests.map((request) => request.replaceAll(String(plain.port), "<plain>"));
        expect({ result, requests, asked: tokenRequests.length }).toMatchSnapshot();
    });

    // A host of its own for each: a tunnel stays open for the next request.
    test.each<[string, Array<"open" | "refuse">, Fields]>([
        ["a plain request", [], { url: "http://target.test/page" }],
        ["a tunnel", ["open"], { url: "https://tunnel.test/page", ignoreTls: true }],
        ["a refused tunnel", ["refuse"], { url: "https://refused.test/page", ignoreTls: true }],
        [
            "a certificate that is read through a second tunnel",
            ["open", "open"],
            { url: "https://certificate.test/page", ignoreTls: true, expiryNotification: true },
        ],
        [
            "a certificate whose tunnel is refused",
            ["open", "refuse"],
            { url: "https://no-certificate.test/page", ignoreTls: true, expiryNotification: true },
        ],
    ])("%s", async (_name, answers, values) => {
        proxy.requests.length = 0;
        proxy.answers = [...answers];
        const result = await check({ proxyId, ...values });
        const requests = proxy.requests.map((request) =>
            request.replaceAll(String(plain.port), "<plain>").replaceAll(String(secure.port), "<secure>")
        );
        expect({ result, requests }).toMatchSnapshot();
    });
});
