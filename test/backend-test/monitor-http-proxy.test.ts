import { defaultAppConfig } from "@/../test/app-config";
import { until } from "@/../test/integration-test/contracts/harness";
import { stubCertificate } from "@/../test/integration-test/contracts/outbound-stub";
import { RecordingProxy } from "@/../test/integration-test/contracts/recording-proxy";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { checkHttpMonitor } from "@/server/monitor-http";

const password = "proxy-password";
const secret = "client-secret";
const credentials = `Basic ${Buffer.from(`user:${password}`).toString("base64")}`;

const requests: Array<string> = [];
let pageStatus: Array<number> = [];

function answer(request: Request) {
    const { pathname } = new URL(request.url);
    requests.push(`${request.method} ${pathname}`);
    return pathname === "/token"
        ? Response.json({ access_token: "new-token", token_type: "Bearer" })
        : // No connection is used again, so that each request shows its way.
          new Response("page", { status: pageStatus.shift() ?? 200, headers: { Connection: "close" } });
}
const site = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: answer });
const plainSite = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });

/** Reachable without a proxy, so it shows any direct connection. */
let directConnections = 0;
const reachable = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
        open(socket) {
            directConnections++;
            socket.end();
        },
        data() {},
    },
});
const direct = `127.0.0.1:${reachable.port}`;

const sites = { secure: site, plain: plainSite };
const httpProxy = new RecordingProxy("http", sites);
const httpsProxy = new RecordingProxy("https", sites);
const [httpPort, httpsPort] = await Promise.all([httpProxy.listen(), httpsProxy.listen()]);

beforeEach(() => {
    requests.length = 0;
    directConnections = 0;
    httpProxy.requests.length = 0;
    httpProxy.answers = [];
    pageStatus = [];
});
afterAll(async () => {
    httpProxy.stop();
    httpsProxy.stop();
    reachable.stop(true);
    await Promise.all([site.stop(true), plainSite.stop(true)]);
});

type Monitor = Parameters<typeof checkHttpMonitor>[0];

const proxyRow = {
    protocol: "http",
    host: "127.0.0.1",
    port: httpPort,
    auth: 1,
    username: "user",
    password,
    active: 1,
    default: 0,
};

/** Checks a page as a heartbeat does, and returns what the monitor shows. */
async function check(values: Partial<Monitor>, proxy: Partial<typeof proxyRow> | null = {}) {
    const heartbeat: Parameters<typeof checkHttpMonitor>[1] = {};
    const certificates: Array<unknown> = [];
    const monitor: Monitor = {
        id: 1,
        name: "Proxied",
        type: "http",
        url: "https://behind-proxy.test/page",
        timeout: 2,
        maxredirects: 0,
        keyword: "",
        jsonPath: "",
        jsonPathOperator: "",
        expectedValue: "",
        user_id: 1,
        proxy_id: 1,
        oauth_token_url: "https://token.test/token",
        oauth_client_id: "id",
        oauth_client_secret: secret,
        getAcceptedStatuscodes: () => ["200-299"],
        getIgnoreTls: () => true,
        isInvertKeyword: () => false,
        isEnabledExpiryNotification: () => false,
        getSaveResponse: () => false,
        getSaveErrorResponse: () => false,
        saveResponseData: () => Promise.resolve(),
        ...values,
    };
    const findProxy = () => Promise.resolve(proxy && { ...proxyRow, ...proxy });
    const store = { findOne: findProxy, getRow: findProxy };
    const message = await checkHttpMonitor(monitor, heartbeat, store, {
        config: defaultAppConfig,
        certificates: {
            observe: (_monitor, info) => {
                certificates.push(info);
                return Promise.resolve();
            },
        },
    }).then(
        () => heartbeat.msg,
        (error: unknown) => describeConnectionError(error, secretsOfMonitor(monitor))
    );
    expect(message).not.toMatch(new RegExp([password, secret, "new-token", credentials].join("|")));
    return { message, certificates };
}

const withCertificate = { isEnabledExpiryNotification: () => true };
const withToken = {
    auth_method: "oauth2-cc",
    oauth_token_url: "http://token.test/token",
    url: "http://behind-proxy.test/page",
};

test("the certificate is read through the proxy of the monitor", async () => {
    for (const host of ["behind-proxy.test:443", "192.0.2.1:443", "[2001:db8::1]:8443"]) {
        httpProxy.requests.length = 0;
        const { message, certificates } = await check({ ...withCertificate, url: `https://${host}/page` });
        expect(message).toBe("200 - OK");
        expect(certificates).toMatchObject([{ certInfo: { subject: { CN: "contract-stub.test" } } }]);
        const connect = `CONNECT ${host} true`;
        expect(httpProxy.requests).toEqual([connect, connect]);
    }
});

test("the certificate is read if the proxy opens the tunnel with another 2xx answer", async () => {
    httpProxy.answers = ["open", "created"];
    const { message, certificates } = await check(withCertificate);
    expect([message, certificates.length]).toEqual(["200 - OK", 1]);
});

test("a proxy that refuses the second connection or never answers it leaves the monitor up", async () => {
    // At once, because two of them use up the time of the monitor. That time also has to be enough for the page.
    await Promise.all(
        (["refuse", "silent", "mute"] as const).map(async (answer) => {
            const proxy = new RecordingProxy("http", sites);
            proxy.answers = ["open", answer];
            const values = { ...withCertificate, url: `https://${direct}/page`, timeout: 5 };
            const { message, certificates } = await check(values, { port: await proxy.listen() });
            expect(message).toBe("200 - OK, but its certificate cannot be read through the proxy");
            expect(certificates).toEqual([]);
            await until(() => proxy.open.size === 0, "a connection to the proxy stays open");
            proxy.stop();
        })
    );
    expect(directConnections).toBe(0);
}, 30_000);

test("the token request takes the proxy, also when the page refuses an old token", async () => {
    expect((await check(withToken)).message).toBe("200 - OK");
    const token = "POST http://token.test/token true";
    const page = "GET http://behind-proxy.test/page true";
    expect(httpProxy.requests).toEqual([token, page]);

    httpProxy.requests.length = 0;
    pageStatus = [401];
    const oauthAccessToken = { access_token: "old", token_type: "Bearer", expires_at: Date.now() / 1000 + 3600 };
    expect((await check({ ...withToken, oauthAccessToken })).message).toBe("200 - OK");
    expect(httpProxy.requests).toEqual([page, token, page]);
});

test("a token without an end is used again, and one that ends at null is replaced", async () => {
    const page = "GET http://behind-proxy.test/page true";
    const old = { access_token: "old", token_type: "Bearer" };
    await check({ ...withToken, oauthAccessToken: old });
    expect(httpProxy.requests).toEqual([page]);

    httpProxy.requests.length = 0;
    await check({ ...withToken, oauthAccessToken: { ...old, expires_at: null } });
    expect(httpProxy.requests).toEqual(["POST http://token.test/token true", page]);
});

const deadPort = 9;
test.each<[string, Partial<typeof proxyRow> | null, string]>([
    ["disabled", { active: 0 }, "Assigned proxy is inactive"],
    ["missing", null, "Assigned proxy is unavailable for this monitor"],
])("a %s proxy fails the check before any request", async (_name, proxy, expected) => {
    const values = { oauth_token_url: `http://${direct}/token`, url: `https://${direct}/page`, ...withCertificate };
    expect((await check({ ...values, auth_method: "oauth2-cc" }, proxy)).message).toBe(expected);
    expect((await check(values, proxy)).message).toBe(expected);
    expect([httpProxy.requests, directConnections]).toEqual([[], 0]);
});

test("a proxy that cannot be reached or refuses is named, and nothing goes around it", async () => {
    for (const scheme of ["http", "https"]) {
        const values = { oauth_token_url: `${scheme}://${direct}/token`, url: `${scheme}://${direct}/page` };
        const unreachable = "The proxy cannot be reached (ECONNREFUSED)";
        expect((await check(values, { port: deadPort })).message).toBe(unreachable);
        expect((await check({ ...values, auth_method: "oauth2-cc" }, { port: deadPort })).message).toBe(
            `The oauth config is invalid. OAuth token request failed: ${unreachable}`
        );
    }
    httpProxy.answers = ["refuse", "refuse"];
    const values = { oauth_token_url: `https://${direct}/token`, url: `https://${direct}/page` };
    expect((await check(values)).message).toBe("The proxy refused the connection (HTTP 407)");
    expect((await check({ ...values, auth_method: "oauth2-cc" })).message).toBe(
        "The oauth config is invalid. OAuth token request failed: The proxy refused the connection (HTTP 407)"
    );
    expect(directConnections).toBe(0);
});

test("without a proxy, the certificate and the token are requested directly", async () => {
    const url = `https://localhost:${site.port}/page`;
    const { message, certificates } = await check({ ...withCertificate, url, proxy_id: null });
    expect([message, certificates.length]).toEqual(["200 - OK", 1]);
    await check({
        ...withToken,
        oauth_token_url: `${plainSite.url}token`,
        url: `${plainSite.url}page`,
        proxy_id: null,
    });
    expect(requests).toEqual(["GET /page", "POST /token", "GET /page"]);
    const refused = await check({ ...withCertificate, url: "https://127.0.0.1:9/page", proxy_id: null });
    expect(refused.message).toContain("Unable to connect");
});

test("an HTTPS proxy with a certificate that is not trusted gets no credentials", async () => {
    const { message } = await check({ getIgnoreTls: () => false }, { protocol: "https", port: httpsPort });
    expect(message).toContain("self signed certificate");
    expect(httpsProxy.requests).toEqual([]);
});
