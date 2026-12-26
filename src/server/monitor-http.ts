import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { checkedText, CheckError, checkError, Excerpt } from "@/server/connection-error";
import { parseJsonSetting } from "@/server/json-setting";
import dayjs from "dayjs";
import type { HttpClientOptions } from "@/server/http-client";
import { checkStatusCode } from "@/server/http-utils";
import { authorization, readCertificate, sendRequest, transportFor } from "@/server/monitor-types/http-request";
import type { LoginSettings, RequestMemory, TransportSettings } from "@/server/monitor-types/http-request";
import type { resolveCoreHttpProxy } from "@/server/proxy-validation";
import { observeUntil } from "@/server/certificate-observer";
import type { CertificateObserver } from "@/server/certificate-observer";
import type { CheckFailed } from "@/server/monitor-types/check";
import type { AppConfigValues } from "@/server/services/app-config";
import { log } from "@/server/logger";
import { UP } from "@/constants";

type ProxyStore = Parameters<typeof resolveCoreHttpProxy>[0];

type HttpRequestOptions = HttpClientOptions;

type HttpHeartbeat = {
    msg?: string;
    ping?: number | null;
    status?: number;
};

type HttpServer = {
    certificates: CertificateObserver;
    config: Pick<AppConfigValues, "logResponseBodyMonitorID">;
};

type HttpMonitor = LoginSettings &
    TransportSettings &
    RequestMemory & {
        id: number | string;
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
        getAcceptedStatuscodes(): string[];
        getIgnoreTls(): boolean;
        isInvertKeyword(): boolean;
        isEnabledExpiryNotification(): boolean;
        getSaveResponse(): boolean;
        getSaveErrorResponse(): boolean;
        saveResponseData(model: HttpHeartbeat, data: unknown): Promise<void>;
    };

/** Runs a part that is rewritten already. It rejects with the error as it was thrown. */
async function runRewritten<A>(effect: Effect.Effect<A, CheckFailed>, signal?: AbortSignal) {
    // An effect runs up to its first wait also with a signal that has aborted.
    signal?.throwIfAborted();
    const outcome = await Effect.runPromise(Effect.result(effect), { signal });
    if (Result.isFailure(outcome)) {
        throw outcome.failure.cause;
    }
    return outcome.success;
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
    const transport = await runRewritten(transportFor(monitor, monitor, store), interruption);
    const authHeaders = await runRewritten(authorization(monitor, monitor, transport, deadline), interruption);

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
            ...authHeaders,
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
    const res = await runRewritten(sendRequest(monitor, monitor, options, deadline), interruption);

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
                const inspected = await runRewritten(readCertificate(monitor, target, deadline), interruption);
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

export { checkHttpMonitor };
