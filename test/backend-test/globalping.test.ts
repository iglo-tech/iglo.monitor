import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import { globalpingCheck, globalpingMonitor } from "@/../test/globalping-check";
import type { GlobalpingValues } from "@/../test/globalping-check";
import { DOWN, UP } from "@/constants";
import type { CertificateMonitor } from "@/server/certificate-observer";
import type { SeenCertificate } from "@/server/services/monitor-certificates";
import type { TypeMemory } from "@/server/monitor-types/check";

// The answers of the API to each kind of request are in the contract suite. Here is what a server process hides.

const probe = { continent: "EU", country: "PL", city: "Warsaw", asn: 1, network: "Net", tags: ["a", "b-2"] };
const place = "Warsaw, PL, EU, Net (AS1), (b-2)";

type Answer = (request: Request) => Response | Promise<Response>;

let requests: Array<Request>;
let creation: Answer;
let measurement: Answer;
let token: Answer;
let fetch: { mockRestore(): void };

interface Result {
    readonly status?: string;
    readonly rawOutput?: string;
    readonly timings?: unknown;
    readonly stats?: unknown;
    readonly statusCode?: number;
    readonly statusCodeName?: string;
    readonly answers?: unknown;
    readonly tls?: unknown;
}

const measured = (result: Result, values: { readonly state?: string; readonly tags?: ReadonlyArray<string> } = {}) =>
    Response.json({ id: "m1", status: "finished", results: [{ probe: { ...probe, ...values }, result }] });
const inProgress = () => Response.json({ id: "m1", status: "in-progress", results: [] });

/** Never answers, as a server that hangs, until the caller gives up. */
const hang: Answer = ({ signal }) =>
    new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

beforeEach(() => {
    requests = [];
    creation = () => Response.json({ id: "m1", probesCount: 1 }, { status: 202 });
    measurement = () => measured({ status: "finished", timings: [{ rtt: 1 }], stats: { avg: 1.5 } });
    token = () => Response.json({ access_token: "fresh", token_type: "Bearer", expires_in: 3600 });
    fetch = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
            async (input: string | URL | Request, init?: RequestInit) => {
                const request = new Request(input, init);
                requests.push(request);
                if (new URL(request.url).hostname === "login.test") {
                    return token(request);
                }
                return request.method === "POST" ? creation(request) : measurement(request);
            },
            { preconnect: () => {} }
        )
    );
});

afterEach(() => fetch.mockRestore());

interface Options {
    readonly server?: Parameters<typeof globalpingCheck>[0];
    readonly memory?: TypeMemory;
    readonly signal?: AbortSignal;
}

const start = (values: GlobalpingValues, { server, memory, signal }: Options = {}) =>
    Effect.runPromise(Effect.result(globalpingCheck(server)(globalpingMonitor(values), memory)), { signal });

/** What a check found, or why it failed. */
async function check(values: GlobalpingValues, options?: Options) {
    const outcome = await start(values, options);
    return outcome._tag === "Success"
        ? outcome.success
        : { failed: outcome.failure.message, findings: outcome.failure.findings };
}

const page = { status: "finished", statusCode: 200, statusCodeName: "OK", rawOutput: "ready", timings: { total: 42 } };
const records = { status: "finished", statusCodeName: "NOERROR", timings: { total: 7 }, answers: [{ value: "A1" }] };

test("the API gets the token and the name of the server", async () => {
    await check({ subtype: "ping" }, { server: { token: "t0ken" } });
    expect(requests).toHaveLength(2);
    for (const { headers } of requests) {
        expect(headers.get("authorization")).toBe("Bearer t0ken");
        expect(headers.get("user-agent")).toBe("test-agent/1.0");
    }
});

test("a server with a token is told to sponsor when its credits run out", async () => {
    creation = () => Response.json({ error: { type: "rate", message: "Too many" } }, { status: 429 });
    expect(await check({ subtype: "ping" }, { server: { token: "t0ken" } })).toMatchObject({
        failed: expect.stringContaining("by sponsoring us or hosting probes"),
    });
    expect(await check({ subtype: "ping" })).toMatchObject({
        failed: expect.stringContaining("by creating an account"),
    });
});

test.each([
    [{ state: "MA", tags: [] }, "Warsaw (MA), PL, EU, Net (AS1)"],
    [{ tags: ["cloud", "eu-1", "eu-2"] }, "Warsaw, PL, EU, Net (AS1), (eu-1)"],
])("a probe with %p is shown as %p", async (values, location) => {
    measurement = () => measured({ timings: [{ rtt: 1 }], stats: { avg: 0 } }, values);
    expect(await check({ subtype: "ping" })).toEqual({ status: UP, msg: `${location} : OK`, ping: 0 });
});

test.each(["ping", "http", "dns"])("%s: a probe that is offline has measured nothing", async (subtype) => {
    measurement = () => measured({ status: "offline", rawOutput: "This probe is offline" });
    expect(await check({ subtype })).toEqual({
        failed: `${place} : Failed: This probe is offline`,
        findings: undefined,
    });
});

test.each(["ping", "http", "dns"])("%s: a probe that failed is a failure, also with times", async (subtype) => {
    const timings = subtype === "ping" ? [{ rtt: 1 }] : { total: 1 };
    measurement = () => measured({ ...page, status: "failed", rawOutput: "refused", timings });
    expect(await check({ subtype })).toEqual({ failed: `${place} : Failed: refused`, findings: undefined });
});

test.each([null, undefined])("ping: times without statistics (%p) are no result", async (stats) => {
    measurement = () => measured({ status: "finished", timings: [{ rtt: 1 }], stats });
    expect(await check({ subtype: "ping" })).toMatchObject({ failed: "Globalping sent a result that cannot be read" });
    measurement = () => measured({ status: "finished", timings: [{ rtt: 1 }], stats: { avg: null } });
    expect(await check({ subtype: "ping" })).toMatchObject({ status: UP, ping: 0 });
});

test("an answer without a result is a failure that says so", async () => {
    measurement = () => Response.json({ id: "m1", status: "finished", results: [] });
    expect(await check({ subtype: "ping" })).toMatchObject({ failed: "Globalping sent a result that cannot be read" });
});

test.each(["traceroute", "", null])("a monitor of the unknown kind %p asks nothing and is down", async (subtype) => {
    // The status is for a monitor that is upside down.
    expect(await check({ subtype })).toEqual({
        failed: "Unknown kind of Globalping check",
        findings: { status: DOWN },
    });
    expect(requests).toEqual([]);
});

test.each<[string, () => void]>([
    ["creates a measurement", () => (creation = hang)],
    ["reads the measurement", () => (measurement = hang)],
    ["waits for the probe", () => (measurement = inProgress)],
])("the time limit ends a check that %s", async (_title, configure) => {
    configure();
    const started = performance.now();
    expect(await check({ subtype: "ping", timeout: 0.1 })).toHaveProperty("failed");
    expect(performance.now() - started).toBeLessThan(450);
});

test("a measurement that does not finish is named", async () => {
    measurement = inProgress;
    expect(await check({ subtype: "ping", timeout: 0.1 })).toMatchObject({
        failed: "Timed out waiting for measurement m1 to finish.",
    });
});

test("no time is left for a request", async () => {
    expect(await check({ timeout: 0, auth_method: "oauth2-cc" })).toMatchObject({
        failed: "Globalping monitor timed out.",
    });
    expect(requests).toEqual([]);
});

const oauth = {
    auth_method: "oauth2-cc",
    oauth_token_url: "https://login.test/token",
    oauth_client_id: "a",
    oauth_client_secret: "b",
    oauth_auth_method: "client_secret_basic",
};
const tokenRequests = () => requests.filter(({ url }) => url.startsWith("https://login.test/"));

test("a token is used until it expires", async () => {
    measurement = () => measured(page);
    const memory: TypeMemory = {};
    await check(oauth, { memory });
    await check(oauth, { memory });
    expect(tokenRequests()).toHaveLength(1);
    memory.oauthAccessToken = { access_token: "old", token_type: "Bearer", expires_at: 1 };
    await check(oauth, { memory });
    expect(tokenRequests()).toHaveLength(2);
    expect(memory.oauthAccessToken).toMatchObject({ access_token: "fresh" });
});

test("a stop ends the token request, and a late token is not kept", async () => {
    const stop = new AbortController();
    const memory: TypeMemory = {};
    let ended = false;
    token = ({ signal }) => {
        signal.addEventListener("abort", () => (ended = true), { once: true });
        stop.abort();
        return Response.json({ access_token: "late", token_type: "Bearer", expires_in: 3600 });
    };
    expect(
        await start(oauth, { memory, signal: stop.signal }).then(
            () => "ended",
            () => "stopped"
        )
    ).toBe("stopped");
    expect(ended).toBe(true);
    expect(memory).toEqual({});
    expect(requests).toHaveLength(1);
});

test.each<[string, (stop: () => void) => void]>([
    [
        "a request",
        (stop) => {
            creation = (request) => {
                stop();
                return hang(request);
            };
        },
    ],
    [
        "a later look at the measurement",
        (stop) => {
            measurement = () => {
                measurement = (request) => {
                    stop();
                    return hang(request);
                };
                return inProgress();
            };
        },
    ],
    [
        "the wait for a probe",
        (stop) => {
            measurement = () => {
                setTimeout(stop, 20);
                return inProgress();
            };
        },
    ],
])("a stop during %s does not wait for it and asks nothing more", async (_title, configure) => {
    const stop = new AbortController();
    configure(() => stop.abort());
    const started = performance.now();
    const outcome = await start({ subtype: "ping" }, { signal: stop.signal }).then(
        () => "ended",
        () => "stopped"
    );
    expect(outcome).toBe("stopped");
    expect(performance.now() - started).toBeLessThan(900);
    const asked = requests.length;
    await Bun.sleep(600);
    expect(requests).toHaveLength(asked);
});

const unused = () => Promise.reject(new Error("Not used"));

/** A database that only writes down what it is told. */
function recordingStore() {
    const written: Array<unknown> = [];
    const exec = async (sql: string, values?: unknown) => void written.push([sql, values]);
    return { written, store: { exec, getAll: unused, transact: unused } };
}

test("dns: the records are stored when they change, also if none matches", async () => {
    measurement = () => measured(records);
    const { written, store } = recordingStore();
    expect(await check({ subtype: "dns", dns_last_result: "A1" }, { server: { store } })).toEqual({
        status: UP,
        msg: `${place} : A1`,
        ping: 7,
    });
    expect(written).toEqual([]);
    expect(await check({ subtype: "dns", keyword: "B" }, { server: { store } })).toEqual({
        failed: `${place} : No record matched. A1`,
        findings: { ping: 7 },
    });
    expect(written).toEqual([["UPDATE `monitor` SET dns_last_result = ? WHERE id = ?", ["A1", 1]]]);
});

test("dns: a keyword is a pattern without case, and only for the types that are searched", async () => {
    measurement = () => measured(records);
    const { written, store } = recordingStore();
    const dns = { subtype: "dns", keyword: String.raw`^a\d$` };
    expect(await check(dns, { server: { store } })).toMatchObject({ status: UP });
    expect(await check({ ...dns, dns_resolve_type: "CAA" }, { server: { store } })).toHaveProperty("failed");
    written.length = 0;
    expect(await check({ ...dns, keyword: "(" }, { server: { store } })).toHaveProperty("failed");
    expect(written).toEqual([]);
});

test("dns: the result of a check that was stopped is not stored", async () => {
    const stop = new AbortController();
    const { written, store } = recordingStore();
    measurement = () => {
        stop.abort();
        return measured(records);
    };
    await start({ subtype: "dns" }, { server: { store }, signal: stop.signal }).catch(() => {});
    await Bun.sleep(20);
    expect(written).toEqual([]);
});

const tls = {
    authorized: false,
    error: "self signed",
    expiresAt: new Date(Date.now() + 5.5 * 86_400_000).toISOString(),
    subject: { CN: "shop.test" },
    issuer: { CN: "issuer" },
    fingerprint256: "AA",
};

test("http: the certificate is observed for the monitor", async () => {
    const observed: Array<unknown> = [];
    const certificates = {
        observe: async (monitor: { readonly id: string | number }, info: SeenCertificate["info"]) =>
            void observed.push([monitor.id, info]),
    };
    measurement = () => measured({ ...page, tls });
    expect(await check({}, { server: { certificates } })).toEqual({
        failed: `${place} : TLS certificate is not authorized: self signed`,
        findings: { ping: 42 },
    });
    // What the page says decides before its certificate.
    expect(await check({ keyword: "ready" }, { server: { certificates } })).toMatchObject({ status: UP });
    expect(observed).toEqual([]);

    expect(await check({ ignore_tls: true }, { server: { certificates } })).toMatchObject({ status: UP });
    expect(observed).toEqual([
        [
            1,
            {
                valid: false,
                certInfo: {
                    subject: tls.subject,
                    issuer: tls.issuer,
                    validTo: new Date(tls.expiresAt),
                    daysRemaining: expect.any(Number),
                    fingerprint: "AA",
                    fingerprint256: "AA",
                    certType: "",
                },
            },
        ],
    ]);
});

test("http: a passed JSON query does not show a password, also one of another type", async () => {
    measurement = () => measured({ ...page, rawOutput: '{"state":"walrus99quokka"}' });
    const query = {
        json_path: "state",
        json_path_operator: "!=",
        expected_value: "x",
        mqtt_password: "walrus99quokka",
    };
    const { msg } = { msg: "", ...(await check(query)) };
    expect(msg).toStartWith(`${place} : JSON query passes (comparing `);
    expect(msg).not.toContain("walrus99quokka");
});

test("http: a passed JSON query does not show the token of the check", async () => {
    token = () => Response.json({ access_token: "walrus99quokka", token_type: "Bearer" });
    measurement = () => measured({ ...page, rawOutput: '{"state":"walrus99quokka"}' });
    const query = { json_path: "state", json_path_operator: "!=", expected_value: "x" };
    const { msg } = { msg: "", ...(await check({ ...oauth, ...query })) };
    expect(msg).toStartWith(`${place} : JSON query passes (comparing `);
    expect(msg).not.toContain("walrus99quokka");
});

test("http: a JSON query without an operator is named as before", async () => {
    measurement = () => measured({ ...page, rawOutput: '{"state":"on"}' });
    expect(await check({ json_path: "state", expected_value: "on" })).toMatchObject({
        failed: expect.stringContaining("Invalid condition undefined"),
    });
});

test.each([true, false])("http: the certificate is observed with the switches of the monitor (%p)", async (isOn) => {
    const switches: Array<unknown> = [];
    const certificates = {
        observe: async (monitor: CertificateMonitor) =>
            void switches.push([monitor.getIgnoreTls(), monitor.isEnabledExpiryNotification()]),
    };
    measurement = () => measured({ ...page, tls: { ...tls, authorized: true } });
    await check({ ignore_tls: isOn, expiry_notification: !isOn }, { server: { certificates } });
    expect(switches).toEqual([[isOn, !isOn]]);
});

test("http: a header of the monitor replaces the one of its credentials", async () => {
    let asked = "";
    creation = async (request) => {
        asked = await request.text();
        return Response.json({ id: "m1", probesCount: 1 }, { status: 202 });
    };
    measurement = () => measured(page);
    const headers = '{"Authorization":"Custom 1","X-Test":"2"}';
    expect(await check({ auth_method: "bearer", bearer_token: "b", headers })).toMatchObject({ status: UP });
    expect(JSON.parse(asked)).toMatchObject({
        measurementOptions: { request: { headers: { Authorization: "Custom 1", "X-Test": "2" } } },
    });
});

test("http: a certificate that cannot be stored fails the check", async () => {
    measurement = () => measured({ ...page, tls: { ...tls, authorized: true } });
    const certificates = { observe: () => Promise.reject(new Error("refused by the test")) };
    expect(await check({}, { server: { certificates } })).toEqual({
        failed: "refused by the test",
        findings: { ping: 42 },
    });
});
