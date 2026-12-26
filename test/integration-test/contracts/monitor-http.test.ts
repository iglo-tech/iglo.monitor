/** What the HTTP, keyword, JSON query, Docker and push monitors do where no other contract test looks. */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import { checkOnce, DOWN, PATIENT, PENDING, StandIn, UP, within, withoutTime } from "./monitor-checks";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;

/** The requests that arrived, as the path and the `Authorization` header. */
const requests: Array<[string, string | null]> = [];
/** Whether `/flaky` answers. */
let isHealthy = false;

const answers = new Map<string, () => Response>([
    ["/page", () => Response.json({ state: "ready", list: [1, 2], nested: { count: 3 } })],
    ["/html", () => new Response(`<html><body>\n<h1>Maintenance</h1>\n<p>${"x".repeat(200)}</p></body></html>`)],
    ["/moved", () => new Response(null, { status: 302, headers: { Location: "/page" } })],
    ["/loop", () => new Response(null, { status: 302, headers: { Location: "/loop" } })],
    ["/broken", () => new Response("gone", { status: 500 })],
    ["/flaky", () => new Response(isHealthy ? "ok" : "gone", { status: isHealthy ? 200 : 500 })],
    ["/token-refused", () => Response.json({ error: "invalid_client" }, { status: 401 })],
    // A Docker daemon that says nothing about the state.
    ["/containers/web/json", () => Response.json({ Name: "/web" })],
    // The head arrives, the body never ends.
    ["/endless", () => new Response(new ReadableStream({ start: (stream) => stream.enqueue("a") }))],
]);

const target = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
        const { pathname } = new URL(request.url);
        requests.push([pathname, request.headers.get("authorization")]);
        return answers.get(pathname)?.() ?? new Response("", { status: 404 });
    },
});
const url = (path: string) => `http://127.0.0.1:${target.port}${path}`;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(async () => {
    await server?.dispose();
    await target.stop(true);
});

const check = (values: Fields) => checkOnce(client, { type: "http", url: url("/page"), timeout: PATIENT, ...values });

async function add(values: Fields) {
    const payload = monitorPayload({ type: "http", url: url("/page"), interval: 3600, timeout: PATIENT, ...values });
    const reply = record(await client.request("add", payload));
    expect(reply.ok).toBe(true);
    return number(reply.monitorID);
}

const beats = (id: number) =>
    server.query("SELECT status, retries, important, response FROM heartbeat WHERE monitor_id = ? ORDER BY id", id);

test.each([
    ["NTLM", { authMethod: "ntlm" }, "NTLM monitor authentication is not supported by the Bun fetch HTTP client"],
    ["mTLS", { authMethod: "mtls" }, "mTLS monitor authentication is not supported by the Bun fetch HTTP client"],
    ["IPv4 only", { ipFamily: "ipv4" }, "Forced IP family selection is not supported by the Bun fetch HTTP client"],
    ["IPv6 only", { ipFamily: "ipv6" }, "Forced IP family selection is not supported by the Bun fetch HTTP client"],
])("a monitor that asks for %s is down, and the target is not asked", async (_name, values, msg) => {
    requests.length = 0;
    expect(await check(values)).toEqual({ status: DOWN, msg });
    expect(requests).toEqual([]);
});

test("a redirect is followed up to the limit of the monitor", async () => {
    expect(await check({ url: url("/moved"), maxredirects: 1 })).toEqual({ status: UP, msg: "200 - OK" });
    for (const values of [
        { url: url("/moved"), maxredirects: 0 },
        // An accepted redirect status does not stand in for following it.
        { url: url("/moved"), maxredirects: 0, accepted_statuscodes: ["300-399"] },
        { url: url("/loop"), maxredirects: 3 },
    ]) {
        expect(await check(values)).toEqual({ status: DOWN, msg: "max redirects exceeded" });
    }
});

test("headers of the monitor replace those of its authentication", async () => {
    requests.length = 0;
    const login = { authMethod: "basic", basic_auth_user: "user", basic_auth_pass: "pass" };
    await check({ ...login, headers: '{"Authorization": "Custom value"}' });
    expect(requests).toEqual([["/page", "Custom value"]]);
});

test("a body that is not the JSON it says is down, and nothing is sent", async () => {
    requests.length = 0;
    const result = await check({ method: "POST", body: "{not json", httpBodyEncoding: "json" });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toStartWith("Your JSON body is invalid. ");
    expect(requests).toEqual([]);
});

test.each([
    ["refuses", "/token-refused"],
    ["does not exist", "/no-token-here"],
])("a token address that %s is down, and the page is not asked", async (_name, path) => {
    requests.length = 0;
    const oauth = {
        authMethod: "oauth2-cc",
        oauth_auth_method: "client_secret_basic",
        oauth_token_url: url(path),
        oauth_client_id: "a",
        oauth_client_secret: "b",
    };
    const result = await check(oauth);
    expect(result.status).toBe(DOWN);
    expect(result.msg).toStartWith("The oauth config is invalid. ");
    expect(requests.map(([asked]) => asked)).toEqual([path]);
});

test("the time limit covers the token request", async () => {
    using silent = new StandIn();
    const oauth = {
        authMethod: "oauth2-cc",
        oauth_auth_method: "client_secret_basic",
        oauth_token_url: `http://127.0.0.1:${silent.port}/token`,
        oauth_client_id: "a",
        oauth_client_secret: "b",
        timeout: 2,
    };
    const result = await within(8, () => check(oauth));
    expect(result.status).toBe(DOWN);
    expect(withoutTime(result.msg)).toBe("The oauth config is invalid. OAuth token request timed out after <time>ms");
    expect(await silent.allClosed()).toBe(true);
});

test("the time limit covers the body of the answer", async () => {
    const result = await within(8, () => check({ url: url("/endless"), timeout: 2 }));
    expect(result.status).toBe(DOWN);
    expect(result.msg).toMatch(/timeout|timed out/i);
});

test("a keyword that is missing from a long page shows the start of its text", async () => {
    const result = await check({ type: "keyword", url: url("/html"), keyword: "absent" });
    expect(result.status).toBe(DOWN);
    expect(result.msg).toMatch(/^200 - OK, but keyword is not in \[Maintenance +x+\.\.\.\]$/);
    expect(result.msg.length).toBeLessThan(100);
});

test.each([
    ["a list", "list", "Error evaluating JSON query: JSON query returned the array "],
    ["an object", "nested", "Error evaluating JSON query: The post-JSON query evaluated response "],
    ["nothing", "absent", "Error evaluating JSON query: Empty or undefined response. "],
])("a JSON query that gives %s is down", async (_name, jsonPath, start) => {
    const query = { type: "json-query", jsonPath, jsonPathOperator: "==", expectedValue: "3" };
    const result = await check(query);
    expect(result.status).toBe(DOWN);
    expect(result.msg).toStartWith(start);
});

test("a response is stored for a success only if both settings ask for it", async () => {
    const id = await add({ saveResponse: true, saveErrorResponse: false });
    await until(() => beats(id).length > 0, "the first check");
    expect(beats(id)).toMatchObject([{ status: UP, response: null }]);
    await client.request("deleteMonitor", id, false);
});

test("a failed check is retried as often as the monitor says before it is down", async () => {
    isHealthy = false;
    const id = await add({ url: url("/flaky"), maxretries: 2, interval: 1, retryInterval: 1 });
    await until(() => beats(id).length >= 4, "four checks", 20_000);
    isHealthy = true;
    await until(() => beats(id).some(({ status }) => status === UP), "the recovery", 20_000);
    await client.request("pauseMonitor", id);
    const stored = beats(id).map(({ status, retries, important }) => [status, retries, important]);
    expect(stored.slice(0, 4)).toEqual([
        // The first beat of a monitor is always important.
        [PENDING, 1, 1],
        [PENDING, 2, 0],
        [DOWN, 3, 1],
        [DOWN, 4, 0],
    ]);
    expect(stored.find(([status]) => status === UP)).toEqual([UP, 0, 1]);
    await client.request("deleteMonitor", id, false);
});

test("a JSON query that does not pass can be left out of the retries", async () => {
    const query = { type: "json-query", jsonPath: "state", jsonPathOperator: "==", expectedValue: "other" };
    const retries = { maxretries: 2, retryOnlyOnStatusCodeFailure: true };
    const mismatched = await add({ ...query, ...retries });
    const refused = await add({ ...query, ...retries, url: url("/broken") });
    await until(() => beats(mismatched).length > 0 && beats(refused).length > 0, "the first checks");
    expect(beats(mismatched)).toMatchObject([{ status: DOWN, retries: 0 }]);
    expect(beats(refused)).toMatchObject([{ status: PENDING, retries: 1 }]);
    await client.request("deleteMonitor", mismatched, false);
    await client.request("deleteMonitor", refused, false);
});

test("a Docker monitor without a host, or with a daemon that gives no state, is down", async () => {
    const docker = { type: "docker", docker_container: "web" };
    requests.length = 0;
    expect(await check({ ...docker, docker_host: null })).toEqual({
        status: DOWN,
        msg: "Failed to load docker host config",
    });
    expect(requests).toEqual([]);

    const host = { name: "no state", dockerType: "tcp", dockerDaemon: `tcp://127.0.0.1:${target.port}` };
    const docker_host = number(record(await client.request("addDockerHost", host, null)).id);
    expect(await check({ ...docker, docker_host })).toEqual({ status: DOWN, msg: "Container state is not available" });
});

test("a push that stays away is retried before the monitor is down", async () => {
    const id = await add({ type: "push", pushToken: "stays-away", maxretries: 1, interval: 1, retryInterval: 1 });
    await until(() => beats(id).length >= 2, "two intervals", 20_000);
    await client.request("pauseMonitor", id);
    expect(beats(id).slice(0, 2)).toMatchObject([
        { status: PENDING, retries: 1 },
        { status: DOWN, retries: 2 },
    ]);
    await client.request("deleteMonitor", id, false);
});
