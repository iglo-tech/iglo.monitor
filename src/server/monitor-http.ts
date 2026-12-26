import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { checkedText, CheckError, checkError, Excerpt } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import dayjs from "dayjs";
import httpClient from "@/server/http-client";
import { checkStatusCode, encodeBase64 } from "@/server/http-utils";
import { getOAuthClientCredentialsToken } from "@/server/oauth-client-credentials";
import type { OAuthAccessToken } from "@/server/oauth-client-credentials";
import { describeProxyFailure, openProxyTunnel } from "@/server/proxy-tunnel";
import { buildProxyFetchOption, resolveCoreHttpProxy } from "@/server/proxy-validation";
import { observeUntil } from "@/server/certificate-observer";
import type { CertificateObserver } from "@/server/certificate-observer";
import type { CheckFailed } from "@/server/monitor-types/check";
import type { AppConfigValues } from "@/server/services/app-config";
import { log } from "@/server/logger";
import { UP } from "@/constants";

type ProxyStore = Parameters<typeof resolveCoreHttpProxy>[0];

type HttpRequestOptions = {
    url?: string;
    method?: string;
    timeout?: number;
    headers?: Record<string, string>;
    accept?: string;
    maxRedirects?: number;
    validateStatus?: (status: number) => boolean;
    data?: unknown;
    params?: Record<string, string>;
    proxy?: ReturnType<typeof buildProxyFetchOption>;
    rejectUnauthorized?: boolean;
    interruption?: AbortSignal;
};

type HttpHeartbeat = {
    msg?: string;
    ping?: number | null;
    status?: number;
};

type HttpServer = {
    certificates: CertificateObserver;
    config: Pick<AppConfigValues, "logResponseBodyMonitorID">;
};

type HttpMonitor = {
    id: number | string;
    name: string;
    type: string;
    url: string;
    method?: string | null;
    timeout: number;
    headers?: string | null;
    body?: unknown;
    httpBodyEncoding?: string | null;
    maxredirects: number;
    cacheBust?: boolean;
    keyword: string;
    jsonPath: string;
    jsonPathOperator: string;
    expectedValue: string;
    ipFamily?: string | null;
    proxy_id?: number | null;
    user_id: number;
    /** Kept for what an error must not show. */
    proxyInUse?: Awaited<ReturnType<typeof resolveCoreHttpProxy>>;
    auth_method?: string | null;
    basic_auth_user?: string | null;
    basic_auth_pass?: string | null;
    bearer_token?: string | null;
    oauthAccessToken?: OAuthAccessToken;
    oauth_token_url: string;
    oauth_client_id: string;
    oauth_client_secret: string;
    oauth_scopes?: string | null;
    oauth_audience?: string | null;
    oauth_auth_method?: string;
    getAcceptedStatuscodes(): string[];
    getIgnoreTls(): boolean;
    isInvertKeyword(): boolean;
    isEnabledExpiryNotification(): boolean;
    getSaveResponse(): boolean;
    getSaveErrorResponse(): boolean;
    saveResponseData(model: HttpHeartbeat, data: unknown): Promise<void>;
};

async function assertFetchHttpTransportSupported(monitor: HttpMonitor, options: HttpRequestOptions, store: ProxyStore) {
    if (monitor.auth_method === "ntlm") {
        throw new CheckError("NTLM monitor authentication is not supported by the Bun fetch HTTP client");
    }

    if (monitor.auth_method === "mtls") {
        throw new CheckError("mTLS monitor authentication is not supported by the Bun fetch HTTP client");
    }

    if (monitor.ipFamily === "ipv4" || monitor.ipFamily === "ipv6") {
        throw new CheckError("Forced IP family selection is not supported by the Bun fetch HTTP client");
    }

    // TLS cert expiry is handled by a separate inspectRemoteCertificate() pass.

    const proxy = await resolveCoreHttpProxy(
        store,
        monitor.type,
        monitor.proxy_id,
        monitor.user_id,
        monitor.getIgnoreTls()
    );
    monitor.proxyInUse = proxy;
    if (proxy) {
        options.proxy = buildProxyFetchOption(proxy);
    }

    if (monitor.getIgnoreTls()) {
        options.rejectUnauthorized = false;
    }
}

async function makeHttpMonitorRequest(
    monitor: HttpMonitor,
    options: HttpRequestOptions,
    finalCall = false,
    deadline = Date.now() + (options.timeout as number)
): ReturnType<typeof httpClient.request> {
    try {
        return await httpClient.request(options);
    } catch (error) {
        /**
         * Make a single attempt to obtain an new access token in the event that
         * the recent api request failed for authentication purposes
         */
        if (
            monitor.auth_method === "oauth2-cc" &&
            (error as { response?: { status?: number } }).response?.status === 401 &&
            !finalCall
        ) {
            let remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new CheckError("HTTP monitor timed out while refreshing OAuth credentials");
            }
            monitor.oauthAccessToken = await makeOAuthClientCredentialsRequest(monitor, remaining, options);
            let oauth2AuthHeader = {
                Authorization: monitor.oauthAccessToken.token_type + " " + monitor.oauthAccessToken.access_token,
            };
            options.headers = { ...options.headers, ...oauth2AuthHeader };
            remaining = deadline - Date.now();
            if (remaining <= 0) {
                throw new CheckError("HTTP monitor timed out after refreshing OAuth credentials");
            }
            options.timeout = remaining;

            return makeHttpMonitorRequest(monitor, options, true, deadline);
        }

        throw options.proxy ? describeProxyFailure(error) : error;
    }
}

/** The certificate of the page, or null. A tunnel that fails must not lead to a direct connection. */
async function readCertificate(monitor: HttpMonitor, { hostname, port }: URL, deadline: number, signal?: AbortSignal) {
    const { inspectRemoteCertificate } = await import("@/server/tls-cert");
    const targetPort = port ? Number(port) : 443;
    const proxy = monitor.proxyInUse;
    const tunnel = proxy
        ? await openProxyTunnel(proxy, `${hostname}:${targetPort}`, deadline - Date.now(), signal)
        : undefined;
    return inspectRemoteCertificate(hostname, targetPort, Math.max(1, deadline - Date.now()), tunnel, signal);
}

/** Runs a part that is rewritten already. It rejects with the error as it was thrown. */
async function runRewritten<A>(effect: Effect.Effect<A, CheckFailed>, signal?: AbortSignal) {
    const outcome = await Effect.runPromise(Effect.result(effect), { signal });
    if (Result.isFailure(outcome)) {
        throw outcome.failure.cause;
    }
    return outcome.success;
}

async function makeOAuthClientCredentialsRequest(
    monitor: HttpMonitor,
    timeout = monitor.timeout * 1000,
    { proxy, interruption }: Pick<HttpRequestOptions, "proxy" | "interruption"> = {}
) {
    log.debug("monitor", `[${monitor.name}] The oauth access-token undefined or expired. Requesting a new token`);
    const oAuthAccessToken = await runRewritten(
        getOAuthClientCredentialsToken(
            monitor.oauth_token_url,
            monitor.oauth_client_id,
            monitor.oauth_client_secret,
            monitor.oauth_scopes,
            monitor.oauth_audience,
            monitor.oauth_auth_method,
            timeout,
            proxy
        ),
        interruption
    );
    if (monitor.oauthAccessToken?.expires_at) {
        log.debug(
            "monitor",
            `[${monitor.name}] Obtained oauth access-token. Expires at ${new Date(monitor.oauthAccessToken?.expires_at * 1000)}`
        );
    } else {
        log.debug("monitor", `[${monitor.name}] Obtained oauth access-token. Time until expiry was not provided`);
    }

    return oAuthAccessToken;
}

/** `interruption` ends the requests. A certificate that has been read by then is not looked at. */
async function checkHttpMonitor(
    monitor: HttpMonitor,
    model: HttpHeartbeat,
    store: ProxyStore,
    server: HttpServer,
    interruption?: AbortSignal
) {
    // Do not do any queries/high loading things before the "model.ping"
    let startTime = dayjs().valueOf();
    const deadline = startTime + monitor.timeout * 1000;
    const remainingTimeout = () => {
        const remaining = deadline - dayjs().valueOf();
        if (remaining <= 0) {
            throw new CheckError("HTTP monitor timed out");
        }
        return remaining;
    };

    // Before the token request, which takes the same proxy.
    const transport: HttpRequestOptions = { interruption };
    await assertFetchHttpTransportSupported(monitor, transport, store);

    // HTTP basic auth
    let basicAuthHeader = {};
    if (monitor.auth_method === "basic") {
        basicAuthHeader = {
            Authorization: "Basic " + encodeBase64(monitor.basic_auth_user, monitor.basic_auth_pass),
        };
    }

    // Bearer token auth
    let bearerAuthHeader = {};
    if (monitor.auth_method === "bearer") {
        bearerAuthHeader = {
            Authorization: "Bearer " + monitor.bearer_token,
        };
    }

    // OIDC: Basic client credential flow.
    // Additional grants might be implemented in the future
    let oauth2AuthHeader = {};
    if (monitor.auth_method === "oauth2-cc") {
        try {
            // A token that does not say when it ends is used for good.
            if (
                monitor.oauthAccessToken === undefined ||
                (monitor.oauthAccessToken.expires_at !== undefined &&
                    new Date((monitor.oauthAccessToken.expires_at ?? 0) * 1000) <= new Date())
            ) {
                monitor.oauthAccessToken = await makeOAuthClientCredentialsRequest(
                    monitor,
                    remainingTimeout(),
                    transport
                );
            }
            oauth2AuthHeader = {
                Authorization: monitor.oauthAccessToken.token_type + " " + monitor.oauthAccessToken.access_token,
            };
        } catch (e) {
            throw checkError`The oauth config is invalid. ${e}`;
        }
    }

    let contentType = null;
    let bodyValue = null;

    if (monitor.body && typeof monitor.body === "string" && monitor.body.trim().length > 0) {
        if (!monitor.httpBodyEncoding || monitor.httpBodyEncoding === "json") {
            try {
                bodyValue = parseJsonSetting(monitor.body);
                contentType = "application/json";
            } catch (e) {
                throw checkError`Your JSON body is invalid. ${e}`;
            }
        } else if (monitor.httpBodyEncoding === "form") {
            bodyValue = monitor.body;
            contentType = "application/x-www-form-urlencoded";
        } else if (monitor.httpBodyEncoding === "xml") {
            bodyValue = monitor.body;
            contentType = "text/xml; charset=utf-8";
        }
    }

    // HTTP client options
    const options: HttpRequestOptions = {
        ...transport,
        url: monitor.url,
        method: (monitor.method || "get").toLowerCase(),
        timeout: remainingTimeout(),
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.9",
        headers: {
            ...(contentType ? { "Content-Type": contentType } : {}),
            ...basicAuthHeader,
            ...bearerAuthHeader,
            ...oauth2AuthHeader,
            ...(monitor.headers ? (parseJsonSetting(monitor.headers) as Record<string, string>) : {}),
        },
        maxRedirects: monitor.maxredirects,
        validateStatus: (status) => {
            return checkStatusCode(status, monitor.getAcceptedStatuscodes());
        },
    };

    if (bodyValue) {
        // The headers of the monitor can replace the content type, but not the format of the body.
        options.data = typeof bodyValue === "string" ? bodyValue : JSON.stringify(bodyValue);
    }

    if (monitor.cacheBust) {
        const randomFloatString = Math.random().toString(36);
        const cacheBust = randomFloatString.substring(2);
        options.params = {
            iglo_monitor_cachebuster: cacheBust,
        };
    }

    log.debug("monitor", `[${monitor.name}] Fetch Options prepared (proxy: ${Boolean(options.proxy)})`);
    log.debug("monitor", `[${monitor.name}] Fetch Request`);

    // Make Request
    let res = await makeHttpMonitorRequest(monitor, options, false, deadline);

    model.msg = `${res.status} - ${res.statusText}`;
    model.ping = dayjs().valueOf() - startTime;

    // Bun fetch does not expose peer certificates, so inspect TLS separately when needed.
    let certificateNote = "";
    if (monitor.isEnabledExpiryNotification()) {
        try {
            const target = new URL(monitor.url);
            if (target.protocol === "https:") {
                certificateNote = transport.proxy ? ", but its certificate cannot be read through the proxy" : "";
                remainingTimeout();
                const inspected = await readCertificate(monitor, target, deadline, interruption);
                if (inspected) {
                    certificateNote = "";
                    await observeUntil(server.certificates, interruption).observe(monitor, inspected);
                }
            }
        } catch (error) {
            log.debug("monitor", `[${monitor.name}] TLS certificate inspection skipped: ${(error as Error).message}`);
        }
    }

    // in the frontend, the save response is only shown if the saveErrorResponse is set
    if (monitor.getSaveResponse() && monitor.getSaveErrorResponse()) {
        await monitor.saveResponseData(model, res.data);
    }

    // eslint-disable-next-line eqeqeq -- the environment value is a string and monitor.id a number
    if (server.config.logResponseBodyMonitorID == monitor.id) {
        log.info("monitor", res.data);
    }

    if (monitor.type === "http") {
        model.status = UP;
    } else if (monitor.type === "keyword") {
        let data = typeof res.data === "string" ? res.data : JSON.stringify(res.data);

        let keywordFound = data.includes(monitor.keyword);
        if (keywordFound === !monitor.isInvertKeyword()) {
            model.msg += ", keyword " + (keywordFound ? "is" : "not") + " found";
            model.status = UP;
        } else {
            data = data.replace(/<[^>]*>?|[\n\r]|\s+/gm, " ").trim();
            const shown = data.length > 50 ? new Excerpt(data, 47) : data;
            throw keywordFound
                ? checkError`${res.status} - ${res.statusText}, but keyword is present in [${shown}]`
                : checkError`${res.status} - ${res.statusText}, but keyword is not in [${shown}]`;
        }
    } else if (monitor.type === "json-query") {
        let data = res.data;

        const { evaluateJsonQuery } = await import("@/server/json-query");
        const { status, response } = await runRewritten(
            evaluateJsonQuery(data, monitor.jsonPath, monitor.jsonPathOperator, monitor.expectedValue),
            interruption
        );

        if (status) {
            model.status = UP;
            model.msg = checkedText(
                monitor
            )`JSON query passes (comparing ${response} ${monitor.jsonPathOperator} ${monitor.expectedValue})`;
        } else {
            throw checkError`JSON query does not pass (comparing ${response} ${monitor.jsonPathOperator} ${monitor.expectedValue})`;
        }
    }

    model.msg += certificateNote;
}

export {
    assertFetchHttpTransportSupported,
    checkHttpMonitor,
    makeHttpMonitorRequest,
    makeOAuthClientCredentialsRequest,
};
