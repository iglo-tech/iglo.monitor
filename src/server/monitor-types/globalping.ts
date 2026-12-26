import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Globalping, IpVersion, MeasurementStatus } from "globalping";
import type { TypedMeasurementRequest } from "globalping";
import { DOWN, UP } from "@/constants";
import { observeUntil } from "@/server/certificate-observer";
import type { CertificateObserver } from "@/server/certificate-observer";
import { checkedText, CheckError, checkError, Excerpt } from "@/server/connection-error";
import { checkStatusCode, encodeBase64 } from "@/server/http-utils";
import { evaluateJsonQuery } from "@/server/json-query";
import { parseJsonSetting } from "@/server/json-setting";
import type { CheckFindings } from "@/server/monitor-record";
import { CheckFailed, checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck, TypeMemory } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";
import { getOAuthClientCredentialsToken } from "@/server/oauth-client-credentials";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { Settings } from "@/server/settings";
import { getDaysRemaining } from "@/server/tls-cert";

/** With all other columns, because the message of a check must not show anything that is private in them. */
const GlobalpingSettings = Schema.StructWithRest(
    Schema.Struct({
        id: Schema.Number,
        name: Schema.Unknown,
        subtype: Schema.Unknown,
        hostname: Schema.Unknown,
        url: Schema.Unknown,
        port: Schema.Unknown,
        location: Schema.Unknown,
        protocol: Schema.Unknown,
        ip_family: Schema.Unknown,
        ping_count: Schema.Unknown,
        method: Schema.Unknown,
        headers: Schema.Unknown,
        cache_bust: Schema.Boolean,
        ignore_tls: Schema.Boolean,
        expiry_notification: Schema.Boolean,
        accepted_statuscodes_json: Schema.Unknown,
        keyword: Schema.Unknown,
        invert_keyword: Schema.Boolean,
        json_path: Schema.Unknown,
        json_path_operator: Schema.Unknown,
        expected_value: Schema.Unknown,
        dns_resolve_server: Schema.Unknown,
        dns_resolve_type: Schema.Unknown,
        dns_last_result: Schema.Unknown,
        auth_method: Schema.Unknown,
        basic_auth_user: Schema.Unknown,
        basic_auth_pass: Schema.Unknown,
        bearer_token: Schema.Unknown,
        oauth_token_url: Schema.Unknown,
        oauth_client_id: Schema.Unknown,
        oauth_client_secret: Schema.Unknown,
        oauth_scopes: Schema.Unknown,
        oauth_audience: Schema.Unknown,
        oauth_auth_method: Schema.Unknown,
        timeout: Schema.Number,
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
);
type GlobalpingSettings = typeof GlobalpingSettings.Type;

const Milliseconds = Schema.optionalKey(Schema.NullOr(Schema.Number));

const Probe = Schema.Struct({
    city: Schema.optionalKey(Schema.Unknown),
    state: Schema.optionalKey(Schema.Unknown),
    country: Schema.optionalKey(Schema.Unknown),
    continent: Schema.optionalKey(Schema.Unknown),
    network: Schema.optionalKey(Schema.Unknown),
    asn: Schema.optionalKey(Schema.Unknown),
    tags: Schema.Array(Schema.String),
});

/** What a probe says for every type of measurement. */
const common = { status: Schema.optionalKey(Schema.Unknown), rawOutput: Schema.optionalKey(Schema.Unknown) };

const PingResult = Schema.Struct({
    ...common,
    timings: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
    stats: Schema.optionalKey(Schema.NullOr(Schema.Struct({ avg: Milliseconds }))),
});

const timings = Schema.optionalKey(Schema.NullOr(Schema.Struct({ total: Milliseconds })));

const Certificate = Schema.Struct({
    authorized: Schema.optionalKey(Schema.Unknown),
    error: Schema.optionalKey(Schema.Unknown),
    expiresAt: Schema.optionalKey(Schema.Unknown),
    subject: Schema.optionalKey(Schema.Unknown),
    issuer: Schema.optionalKey(Schema.Unknown),
    fingerprint256: Schema.optionalKey(Schema.Unknown),
});

const HttpResult = Schema.Struct({
    ...common,
    timings,
    statusCode: Schema.optionalKey(Schema.Unknown),
    statusCodeName: Schema.optionalKey(Schema.Unknown),
    tls: Schema.optionalKey(Schema.NullOr(Certificate)),
});

const DnsResult = Schema.Struct({
    ...common,
    timings,
    statusCodeName: Schema.optionalKey(Schema.Unknown),
    answers: Schema.optionalKey(
        Schema.NullOr(Schema.Array(Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) })))
    ),
});

/** The record types whose values a keyword is looked for in. */
const SEARCHED_RECORDS: ReadonlySet<unknown> = new Set([
    "A",
    "AAAA",
    "ANY",
    "CNAME",
    "DNSKEY",
    "DS",
    "HTTPS",
    "MX",
    "NS",
    "NSEC",
    "PTR",
    "RRSIG",
    "SOA",
    "SRV",
    "SVCB",
    "TXT",
]);

/** Such as "Ashburn (VA), US, NA, Amazon.com (AS14618), (aws-us-east-1)". */
function locationOf({ city, state, country, continent, network, asn, tags }: typeof Probe.Type) {
    // A tag that ends in a number is likely a region of a cloud.
    const region = tags.find((tag) => Number.isInteger(Number(tag.slice(-1))));
    return [
        `${String(city)}${state ? ` (${String(state)})` : ""}`,
        String(country),
        String(continent),
        `${String(network)} (AS${String(asn)})`,
        ...(region ? [`(${region})`] : []),
    ].join(", ");
}

/** An error of the API with everything that it says about the request. */
function describeApiError(error: { readonly type: string; readonly message: string; readonly params?: unknown }) {
    const { type, message, params } = error;
    const details = typeof params === "object" && params !== null ? Object.entries(params) : [];
    return [`${type} ${message}.`, ...details.map(([name, value]) => `${name}: ${String(value)}`)].join("\n");
}

const CREDITS = "https://dash.globalping.io?view=add-credits";
const outOfCredits = (hasToken: boolean) =>
    new CheckError(
        hasToken
            ? `You have run out of credits. Get higher limits by sponsoring us or hosting probes. Learn more at ${CREDITS}.`
            : `You have run out of credits. Get higher limits by creating an account. Sign up at ${CREDITS}.`
    );

/** Fails like a check that has found something. */
const failedWith = (findings: Partial<CheckFindings>) => (cause: unknown) =>
    new CheckFailed({ message: checkFailed(cause).message, cause, findings });

/** The milliseconds until the deadline, or a failure. */
const remainingUntil = (deadline: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
        now < deadline
            ? Effect.succeed(deadline - now)
            : Effect.fail(checkFailed(new CheckError("Globalping monitor timed out.")))
    );

interface Api {
    readonly token: string | undefined;
    readonly userAgent: string;
    readonly deadline: number;
}

/**
 * A call of the API with the time that is left. The driver takes no signal: a stop does not wait for the call, which
 * ends at the deadline.
 */
const call = <A>({ token, userAgent, deadline }: Api, ask: (client: Globalping<false>) => Promise<A>) =>
    Effect.flatMap(remainingUntil(deadline), (timeout) =>
        attempt(() => ask(new Globalping({ auth: token, userAgent, timeout })))
    );

const logDebug = (message: string) => Effect.logDebug(message).pipe(Effect.annotateLogs(logModule("monitor")));

/** Waits until a measurement is no longer in progress. */
const awaitMeasurement = Effect.fnUntraced(function* (api: Api, id: string) {
    const poll = call(api, (client) => client.getMeasurement(id));
    let answer = yield* poll;
    while (answer.ok && answer.data.status === MeasurementStatus.IN_PROGRESS) {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.sleep(Math.max(0, Math.min(500, api.deadline - now)));
        if ((yield* Clock.currentTimeMillis) >= api.deadline) {
            return yield* checkFailed(checkError`Timed out waiting for measurement ${id} to finish.`);
        }
        answer = yield* poll;
    }
    return answer;
});

const unreadable = () => checkFailed(new CheckError("Globalping sent a result that cannot be read"));

const notMeasured = (location: string, { rawOutput }: { readonly rawOutput?: unknown }) =>
    checkFailed(checkError`${location} : Failed: ${rawOutput}`);

/** Lets a probe measure, and returns what it says. Fails if the probe could not. */
const measure = Effect.fnUntraced(function* <
    Result extends { readonly status?: unknown; readonly rawOutput?: unknown },
>(
    api: Api,
    settings: GlobalpingSettings,
    Result: Schema.Decoder<Result>,
    request: { readonly type: "ping" | "http" | "dns"; readonly target: string; readonly measurementOptions: object }
) {
    const { type, target, measurementOptions } = request;
    yield* logDebug(`Globalping create measurement: ${type} ${target}`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The API checks the stored values and says what is wrong.
    const body = {
        type,
        target,
        inProgressUpdates: false,
        limit: 1,
        locations: [{ magic: settings.location }],
        measurementOptions,
    } as TypedMeasurementRequest;
    const create = call(api, (client) => client.createMeasurement(body));
    const first = yield* create;
    const created = !first.ok && Globalping.isHttpStatus(500, first) ? yield* create : first;
    if ("error" in created.data) {
        const reason = Globalping.isHttpStatus(429, created)
            ? outOfCredits(api.token !== undefined)
            : describeApiError(created.data.error);
        return yield* checkFailed(checkError`Failed to create measurement: ${reason}`);
    }

    const { id } = created.data;
    yield* logDebug(`Globalping fetch measurement: ${id}`);
    const { data } = yield* awaitMeasurement(api, id);
    if ("error" in data) {
        const reason = describeApiError(data.error);
        return yield* checkFailed(checkError`Failed to fetch measurement (${id}): ${reason}`);
    }
    yield* Effect.try({ try: () => Globalping.assertMeasurementFinished(data), catch: checkFailed });

    const Results = Schema.NonEmptyArray(Schema.Struct({ probe: Probe, result: Result }));
    const [{ probe, result }] = yield* Schema.decodeUnknownEffect(Results)(data.results).pipe(
        Effect.mapError(unreadable)
    );
    const location = locationOf(probe);
    return result.status === "failed" ? yield* notMeasured(location, result) : { location, result };
});

const ipVersionOf = ({ ip_family }: GlobalpingSettings) => {
    if (ip_family === "ipv4") {
        return { ipVersion: IpVersion[4] };
    }
    return ip_family === "ipv6" ? { ipVersion: IpVersion[6] } : {};
};

const resolverOf = ({ dns_resolve_server }: GlobalpingSettings) =>
    dns_resolve_server ? { resolver: dns_resolve_server } : {};

const checkPing = Effect.fnUntraced(function* (api: Api, settings: GlobalpingSettings) {
    const { location, result } = yield* measure(api, settings, PingResult, {
        type: "ping",
        target: String(settings.hostname),
        measurementOptions: {
            packets: settings.ping_count,
            protocol: settings.protocol,
            ...(settings.protocol === "TCP" && settings.port ? { port: settings.port } : {}),
            ...ipVersionOf(settings),
        },
    });
    if (!result.timings?.length) {
        return yield* notMeasured(location, result);
    }
    if (!result.stats) {
        return yield* unreadable();
    }
    return { status: UP, msg: `${location} : OK`, ping: result.stats.avg || 0 };
});

const oauthHeader = Effect.fnUntraced(function* (settings: GlobalpingSettings, memory: TypeMemory, timeout: number) {
    if (new Date((memory.oauthAccessToken?.expires_at ?? 0) * 1000) <= new Date()) {
        memory.oauthAccessToken = yield* getOAuthClientCredentialsToken(
            settings.oauth_token_url,
            settings.oauth_client_id,
            settings.oauth_client_secret,
            settings.oauth_scopes,
            settings.oauth_audience,
            settings.oauth_auth_method,
            timeout
        );
    }
    const token = memory.oauthAccessToken;
    return `${String(token?.token_type)} ${String(token?.access_token)}`;
});

const authorizationOf = Effect.fnUntraced(function* (
    settings: GlobalpingSettings,
    memory: TypeMemory,
    deadline: number
) {
    switch (settings.auth_method) {
        case "basic":
            return { Authorization: `Basic ${encodeBase64(settings.basic_auth_user, settings.basic_auth_pass)}` };
        case "bearer":
            return { Authorization: `Bearer ${String(settings.bearer_token)}` };
        case "oauth2-cc": {
            const Authorization = yield* oauthHeader(settings, memory, yield* remainingUntil(deadline)).pipe(
                Effect.mapError(({ cause }) => checkFailed(checkError`The oauth config is invalid. ${cause}`))
            );
            return { Authorization };
        }
        default:
            return {};
    }
});

/** The message of an up monitor whose page has the keyword, or does not have it if that is what the owner wants. */
function judgeKeyword(settings: GlobalpingSettings, output: string, answer: string) {
    const isFound = output.includes(String(settings.keyword));
    if (isFound !== settings.invert_keyword) {
        return Effect.succeed(`${answer}, keyword ${isFound ? "is" : "not"} found`);
    }
    const text = output.replaceAll(/<[^>]*>?|[\n\r]|\s+/gm, " ").trim();
    const shown = text.length > 50 ? new Excerpt(text, 47) : text;
    return Effect.fail(
        checkFailed(
            isFound
                ? checkError`${answer}, but keyword is present in [${shown}]`
                : checkError`${answer}, but keyword is not in [${shown}]`
        )
    );
}

const judgeJson = Effect.fnUntraced(function* (
    settings: GlobalpingSettings,
    { oauthAccessToken }: TypeMemory,
    output: unknown,
    location: string
) {
    const { json_path, expected_value } = settings;
    const operator = String(settings.json_path_operator ?? undefined);
    const { status, response } = yield* evaluateJsonQuery(
        output,
        json_path ? String(json_path) : "",
        operator,
        String(expected_value)
    );
    return status
        ? checkedText({
              ...settings,
              oauthAccessToken,
          })`${location} : JSON query passes (comparing ${response} ${operator} ${expected_value})`
        : yield* checkFailed(
              checkError`${location} : JSON query does not pass (comparing ${response} ${operator} ${expected_value})`
          );
});

const makeCheckHttp = (certificates: CertificateObserver) => {
    /** Stores the certificate, and tells the owner if it ends soon. */
    const observe = (settings: GlobalpingSettings, seen: typeof Certificate.Type) => {
        const validTo = new Date(String(seen.expiresAt));
        const fingerprint = String(seen.fingerprint256 ?? "");
        const info = {
            valid: seen.authorized,
            certInfo: {
                subject: Object.assign({}, seen.subject),
                issuer: seen.issuer,
                validTo,
                daysRemaining: getDaysRemaining(new Date(), validTo),
                fingerprint,
                fingerprint256: fingerprint,
                certType: "",
            },
        };
        const monitor = {
            id: settings.id,
            name: String(settings.name),
            url: typeof settings.url === "string" ? settings.url : null,
            getIgnoreTls: () => settings.ignore_tls,
            isEnabledExpiryNotification: () => settings.expiry_notification,
        };
        return attempt((signal) => observeUntil(certificates, signal).observe(monitor, info));
    };

    return Effect.fnUntraced(function* (api: Api, settings: GlobalpingSettings, memory: TypeMemory) {
        const url = yield* Effect.try({ try: () => new URL(String(settings.url)), catch: checkFailed });
        const protocol = settings.protocol === "HTTP2" ? "HTTP2" : url.protocol.replace(":", "").toUpperCase();
        const authorization = yield* authorizationOf(settings, memory, api.deadline);
        const headers = yield* Effect.try({
            try: () => ({
                ...authorization,
                ...Object.assign({}, settings.headers ? parseJsonSetting(String(settings.headers)) : {}),
            }),
            catch: checkFailed,
        });
        if (settings.cache_bust) {
            url.searchParams.set("iglo_monitor_cachebuster", Math.random().toString(36).slice(2));
        }

        const { location, result } = yield* measure(api, settings, HttpResult, {
            type: "http",
            target: url.hostname,
            measurementOptions: {
                request: {
                    host: url.hostname,
                    path: url.pathname,
                    query: url.search ? url.search.slice(1) : undefined,
                    method: settings.method,
                    headers,
                },
                protocol,
                ...(url.port ? { port: Number(url.port) } : {}),
                ...ipVersionOf(settings),
                ...resolverOf(settings),
            },
        });
        if (!result.timings) {
            return yield* notMeasured(location, result);
        }

        const ping = result.timings.total || 0;
        const judge = Effect.gen(function* () {
            const { statusCode, statusCodeName, rawOutput, tls } = result;
            const accepted = yield* Effect.try({
                try: () => {
                    const codes: unknown = JSON.parse(String(settings.accepted_statuscodes_json));
                    return typeof statusCode === "number" && checkStatusCode(statusCode, codes);
                },
                catch: checkFailed,
            });
            if (!accepted) {
                return yield* checkFailed(
                    checkError`${location} : Status code ${statusCode} not accepted. Output: ${rawOutput}`
                );
            }
            if (settings.keyword) {
                const answer = `${location} : ${String(statusCode)} - ${String(statusCodeName)}`;
                return yield* judgeKeyword(settings, String(rawOutput), answer);
            }
            if (settings.expected_value) {
                return yield* judgeJson(settings, memory, rawOutput, location);
            }
            if (tls) {
                if (!settings.ignore_tls && protocol === "HTTPS" && !tls.authorized) {
                    return yield* checkFailed(
                        checkError`${location} : TLS certificate is not authorized: ${tls.error}`
                    );
                }
                yield* observe(settings, tls);
            }
            return `${location} : OK`;
        });
        const msg = yield* Effect.mapError(judge, ({ cause }) => failedWith({ ping })(cause));
        return { status: UP, msg, ping };
    });
};

/** Lets a probe of Globalping, somewhere in the world, ask the target. */
export const makeGlobalpingCheck = ({
    settings: store,
    certificates,
    getUserAgent,
}: {
    readonly settings: Pick<Settings, "get">;
    readonly certificates: CertificateObserver;
    readonly getUserAgent: () => string;
}) =>
    Effect.gen(function* () {
        const sqlite = yield* Sqlite;
        const userAgent = getUserAgent();
        const checkHttp = makeCheckHttp(certificates);

        const checkDns = Effect.fnUntraced(function* (api: Api, settings: GlobalpingSettings) {
            const { location, result } = yield* measure(api, settings, DnsResult, {
                type: "dns",
                target: String(settings.hostname),
                measurementOptions: {
                    query: { type: settings.dns_resolve_type },
                    port: settings.port,
                    protocol: settings.protocol,
                    ...ipVersionOf(settings),
                    ...resolverOf(settings),
                },
            });
            if (!result.timings) {
                return yield* notMeasured(location, result);
            }
            const values = (result.answers ?? []).map(({ value }) => value);
            const isMatched =
                !settings.keyword ||
                (yield* Effect.try({
                    try: () => {
                        const pattern = new RegExp(String(settings.keyword), "i");
                        return (
                            SEARCHED_RECORDS.has(settings.dns_resolve_type) &&
                            values.some((value) => pattern.test(String(value)))
                        );
                    },
                    catch: checkFailed,
                }));
            const found = values.join(" | ");
            if (settings.dns_last_result !== found) {
                yield* sqlite
                    .exec("UPDATE `monitor` SET dns_last_result = ? WHERE id = ?", [found, settings.id])
                    .pipe(Effect.mapError(checkFailed));
            }

            const ping = result.timings.total || 0;
            const message = found || `No records found. ${String(result.statusCodeName)}`;
            return isMatched
                ? { status: UP, msg: `${location} : ${message}`, ping }
                : yield* failedWith({ ping })(checkError`${location} : No record matched. ${message}`);
        });

        const check: MonitorCheck<GlobalpingSettings>["check"] = Effect.fnUntraced(function* (settings, memory) {
            const token = yield* attempt(() => store.get("globalpingApiToken"));
            const deadline = (yield* Clock.currentTimeMillis) + settings.timeout * 1000;
            const api = { token: token ? String(token) : undefined, userAgent, deadline };
            switch (settings.subtype) {
                case "ping":
                    return yield* checkPing(api, settings);
                case "http":
                    return yield* checkHttp(api, settings, memory);
                case "dns":
                    return yield* checkDns(api, settings);
                default:
                    // Also upside down: that nobody checked is no good news.
                    return yield* failedWith({ status: DOWN })(new CheckError("Unknown kind of Globalping check"));
            }
        });

        return { config: GlobalpingSettings, check } satisfies MonitorCheck<GlobalpingSettings>;
    });
