import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, record, string } from "./harness";
import type { Client, Fields } from "./harness";
import { checkBeat, DOWN, expectNoSecret, PATIENT, UP } from "./monitor-checks";

setDefaultTimeout(60_000);

const token = "globalping-t0ken-0123456789";
const password = "s3cret-Passw0rd";
const bearer = "bearer-t0ken-0123456789";
const clientSecret = "cl1ent-s3cret-0123456789";
const accessToken = "acc3ss-t0ken-0123456789";

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
});

afterAll(() => server?.dispose());

const probe = {
    continent: "NA",
    country: "US",
    city: "Ashburn",
    state: "VA",
    asn: 14_618,
    network: "Amazon.com",
    tags: ["datacenter", "aws-us-east-1"],
};

const finished = (result: Fields) => () =>
    Response.json({
        id: "contract",
        type: "any",
        status: "finished",
        results: [{ probe, result: { status: "finished", rawOutput: "", ...result } }],
    });
const created = () => Response.json({ id: "contract", probesCount: 1 }, { status: 202 });
const refused = (status: number, error: Fields) => () => Response.json({ error }, { status });

/** The API: it answers the measurement requests in turn, and always gives the same result. */
function api(result: () => Response, ...creations: Array<() => Response>) {
    server.outbound.respond = ({ method, url }) => {
        if (new URL(url).hostname === "login.test") {
            return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600 });
        }
        return method === "POST" ? (creations.shift() ?? created)() : result();
    };
}

/** What a check stored, and the measurements that it asked for. */
async function check(values: Fields) {
    const before = server.outbound.requests.length;
    const beat = await checkBeat(client, { type: "globalping", location: "world", timeout: PATIENT, ...values });
    expectNoSecret(server, beat, [token, password, bearer, clientSecret, accessToken]);
    const asked = server.outbound.requests
        .slice(before)
        .filter(({ method, url }) => method === "POST" && url.includes("globalping"))
        .map(({ body }) => record(JSON.parse(body)));
    return { ...beat, asked };
}

const ping = (values: Fields = {}) => check({ subtype: "ping", hostname: "monitor.test", protocol: "ICMP", ...values });
const http = (values: Fields = {}) =>
    check({ subtype: "http", url: "https://monitor.test/health?a=1", protocol: "HTTPS", method: "GET", ...values });
const dns = (values: Fields = {}) =>
    check({ subtype: "dns", hostname: "monitor.test", protocol: "UDP", port: 53, dns_resolve_type: "A", ...values });

test("a server without a token asks without one, and says how to get more credits", async () => {
    api(finished({}), refused(429, { type: "rate_limit_exceeded", message: "Too many" }));
    const { status, msg } = await ping();
    expect({ status, msg }).toMatchSnapshot();
    expect(server.outbound.requests.at(-1)?.headers).not.toHaveProperty("authorization");
    expect(record(await client.request("setSettings", { globalpingApiToken: token }, "")).ok).toBe(true);
});

const pong = finished({ timings: [{ rtt: 5 }], stats: { avg: 5.4 } });

test("ping: what is asked for, and the results", async () => {
    api(pong);
    expect(await ping({ ping_count: 2 })).toMatchSnapshot("up");
    expect(await ping({ protocol: "TCP", port: 443, ipFamily: "ipv6" })).toMatchSnapshot("TCP over IPv6");
    expect(await ping({ ipFamily: "ipv4" })).toMatchSnapshot("IPv4");
    api(finished({ status: "failed", rawOutput: "unknown host" }));
    expect(await ping()).toMatchSnapshot("failed");
    api(finished({ timings: [], stats: {}, rawOutput: "100% packet loss" }));
    expect(await ping()).toMatchSnapshot("no answer");
});

test("the API: an error with details, a second try, a measurement in progress and one that is gone", async () => {
    const invalid = { type: "validation_error", message: "Invalid", params: { target: "is private", limit: "low" } };
    api(pong, refused(400, invalid));
    expect(await ping()).toMatchSnapshot("details");

    const broken = refused(500, { type: "api_error", message: "Broken" });
    api(pong, broken);
    const secondTry = await ping();
    expect(secondTry).toMatchObject({ status: UP });
    expect(secondTry.asked).toHaveLength(2);
    api(pong, broken, broken);
    const twice = await ping();
    expect(twice).toMatchSnapshot("broken twice");

    let polls = 0;
    api(() => (polls++ === 0 ? Response.json({ id: "contract", status: "in-progress", results: [] }) : pong()));
    expect(await ping()).toMatchObject({ status: UP, ping: 5.4 });
    expect(polls).toBe(2);

    api(refused(404, { type: "not_found", message: "Gone" }));
    expect(await ping()).toMatchSnapshot("gone");
});

const page = {
    statusCode: 200,
    statusCodeName: "OK",
    timings: { total: 42 },
    rawOutput: '{"state":"ready"}',
    tls: {
        authorized: true,
        expiresAt: "2050-01-01T00:00:00.000Z",
        subject: { CN: "monitor.test" },
        issuer: { CN: "Contract CA" },
        fingerprint256: "AA:BB",
    },
};

test("http: what is asked for", async () => {
    api(finished(page));
    expect(await http({ headers: '{"X-Test":"1"}', ipFamily: "ipv4" })).toMatchSnapshot("headers and IPv4");
    expect(
        await http({
            url: "http://monitor.test:8080/",
            protocol: "HTTP2",
            method: "HEAD",
            ipFamily: "ipv6",
            dns_resolve_server: "192.0.2.53",
        })
    ).toMatchSnapshot("HTTP2, a port, IPv6 and a resolver");
    const { asked } = await http({ cacheBust: true });
    expect(JSON.stringify(asked)).toMatch(/"query":"a=1&iglo_monitor_cachebuster=[\da-z]+"/);
});

test("http: the credentials", async () => {
    api(finished(page));
    const headersOf = ({ asked: [measurement] }: Awaited<ReturnType<typeof http>>) =>
        record(record(record(measurement?.measurementOptions).request).headers);

    const basic = await http({ authMethod: "basic", basic_auth_user: "user", basic_auth_pass: password });
    expect(headersOf(basic)).toEqual({ Authorization: `Basic ${btoa(`user:${password}`)}` });
    const withBearer = await http({ authMethod: "bearer", bearer_token: bearer });
    expect(headersOf(withBearer)).toEqual({ Authorization: `Bearer ${bearer}` });

    const oauth = {
        authMethod: "oauth2-cc",
        oauth_token_url: "https://login.test/token",
        oauth_client_id: "client",
        oauth_client_secret: clientSecret,
        oauth_auth_method: "client_secret_basic",
    };
    const withOAuth = await http(oauth);
    expect(withOAuth).toMatchObject({ status: UP });
    expect(headersOf(withOAuth)).toEqual({ Authorization: `Bearer ${accessToken}` });
    server.outbound.respond = () => Response.json({ error: "invalid_client" }, { status: 401 });
    expect(await http(oauth)).toMatchSnapshot("a refused client");
});

test("http: the status code, the certificate and a failure", async () => {
    api(finished({ ...page, statusCode: 503, statusCodeName: "Service Unavailable", rawOutput: "busy" }));
    expect(await http()).toMatchSnapshot("not accepted");
    expect(await http({ accepted_statuscodes: ["500-599"] })).toMatchObject({ status: UP, ping: 42 });

    const mark = client.mark();
    api(finished(page));
    expect(await http()).toMatchObject({ status: UP });
    const [, certificate] = await client.next(mark, "certInfo");
    const { valid, certInfo } = record(JSON.parse(string(certificate)));
    expect(valid).toBe(true);
    expect({ ...record(certInfo), daysRemaining: "N" }).toMatchSnapshot("the certificate");

    api(finished({ ...page, tls: { ...page.tls, authorized: false, error: "self signed" } }));
    expect(await http()).toMatchSnapshot("a certificate that is not trusted");
    expect(await http({ ignoreTls: true })).toMatchObject({ status: UP });

    api(finished({ status: "failed", rawOutput: "connect ECONNREFUSED" }));
    expect(await http()).toMatchSnapshot("failed");
});

test("http: a keyword and a JSON query", async () => {
    const words = `<b>state</b>\n is   ready, ${"and more ".repeat(10)}`;
    api(finished({ ...page, rawOutput: words }));
    expect((await http({ keyword: "ready" })).msg).toMatchSnapshot("keyword");
    expect((await http({ keyword: "absent" })).msg).toMatchSnapshot("no keyword");
    expect((await http({ keyword: "ready", invertKeyword: true })).msg).toMatchSnapshot("unwanted keyword");
    expect((await http({ keyword: "absent", invertKeyword: true })).msg).toMatchSnapshot("no unwanted keyword");

    api(finished(page));
    const query = { jsonPath: "state", jsonPathOperator: "==" };
    const passes = await http({ ...query, expectedValue: "ready" });
    const fails = await http({ ...query, expectedValue: "asleep" });
    expect([passes.status, fails.status]).toEqual([UP, DOWN]);
    expect([passes.msg, fails.msg]).toMatchSnapshot("JSON query");
});

test("dns: what is asked for, and the results", async () => {
    const answers = [{ value: "192.0.2.1" }, { value: "192.0.2.2" }];
    const found = { statusCodeName: "NOERROR", timings: { total: 7 }, answers };
    api(finished(found));
    expect(await dns({ dns_resolve_server: "192.0.2.53", ipFamily: "ipv4" })).toMatchSnapshot("records");
    expect(await dns({ keyword: String.raw`2\.2$`, ipFamily: "ipv6" })).toMatchSnapshot("a record that matches");
    expect(await dns({ keyword: "203" })).toMatchSnapshot("no record that matches");
    api(finished({ ...found, statusCodeName: "NXDOMAIN", answers: [] }));
    expect(await dns()).toMatchSnapshot("no records");
    api(finished({ status: "failed", rawOutput: "timed out" }));
    expect(await dns()).toMatchSnapshot("failed");
});
