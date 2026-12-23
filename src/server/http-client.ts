import { redactHttpErrorUrls } from "@/server/http-error-url";

type ClientDefaults = {
    timeout: number;
    headers: Record<string, string>;
};

const UNSUPPORTED_OPTIONS = ["httpAgent", "httpsAgent", "transport", "agent"] as const;

type TransportOptions = Pick<BunFetchRequestInit, "proxy" | "tls">;

type HttpClientOptions = Partial<ClientDefaults> &
    TransportOptions &
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- These options are only refused, never read, until #117 owns the outgoing client.
    Partial<Record<(typeof UNSUPPORTED_OPTIONS)[number], unknown>> & {
        url?: string;
        baseURL?: string;
        // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- Callers pass any value and it is sent as text, until #117 owns the outgoing client.
        params?: Record<string, unknown>;
        method?: string;
        accept?: string;
        body?: unknown;
        data?: unknown;
        signal?: AbortSignal | null;
        socketPath?: string;
        cert?: Bun.TLSOptions["cert"];
        key?: Bun.TLSOptions["key"];
        ca?: Bun.TLSOptions["ca"];
        rejectUnauthorized?: boolean;
        maxRedirects?: number;
        validateStatus?: (status: number) => boolean;
    };

type HttpClientResponse = {
    data: unknown;
    status: number;
    statusText: string;
    headers: Headers;
    url: string;
    request: null;
};

// oxlint-disable-next-line iglo/no-global-state -- Client-wide defaults, until #117 owns the outgoing client.
const defaultOptions: ClientDefaults = { timeout: 300_000, headers: {} };

function setDefaults(options: Partial<ClientDefaults> = {}) {
    if (options.timeout !== undefined) {
        defaultOptions.timeout = options.timeout;
    }
    if (options.headers) {
        defaultOptions.headers = { ...defaultOptions.headers, ...options.headers };
    }
}

class HttpClientError extends Error {
    constructor(
        message: string,
        readonly response: HttpClientResponse | null = null,
        readonly code: string | null = null
    ) {
        super(message);
        this.name = "HttpClientError";
    }
}

function appendParams(url: string, params: HttpClientOptions["params"]) {
    if (!params) {
        return url;
    }
    const parsed = new URL(url);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            parsed.searchParams.set(key, String(value));
        }
    }
    return parsed.toString();
}

function resolveRequestUrl(options: HttpClientOptions) {
    let url = options.url ?? "";

    if (options.baseURL && url && !/^https?:\/\//.test(url)) {
        url = new URL(url, options.baseURL).toString();
    } else if (options.baseURL && !url) {
        url = options.baseURL;
    }

    return appendParams(url, options.params);
}

function normalizeBody(body: unknown, headers: Headers): RequestInit["body"] {
    if (body === null || body === undefined) {
        return undefined;
    }
    if (typeof body === "string" || body instanceof URLSearchParams || body instanceof FormData) {
        return body;
    }

    const contentType = headers.get("Content-Type") || headers.get("content-type") || "";
    if (!contentType || contentType.includes("application/json")) {
        if (!contentType) {
            headers.set("Content-Type", "application/json");
        }
        return JSON.stringify(body);
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- `fetch` checks what callers without types pass, until #117 owns the outgoing client.
    return body as RequestInit["body"];
}

// oxlint-disable-next-line quality/no-unknown-returns -- Every caller expects another shape, until #117 owns the outgoing client.
async function readResponse(response: Response): Promise<unknown> {
    const text = await response.text();
    const contentType = response.headers.get("content-type") || "";

    if (contentType.includes("application/json") && text.length > 0) {
        try {
            return JSON.parse(text);
        } catch {
            return text;
        }
    }

    return text;
}

function timeoutSignal(timeout: number) {
    if (!timeout || timeout <= 0) {
        return null;
    }
    if (AbortSignal.timeout) {
        return AbortSignal.timeout(timeout);
    }
    const controller = new AbortController();
    setTimeout(() => controller.abort(), timeout);
    return controller.signal;
}

function assertSupportedOptions(options: HttpClientOptions) {
    for (const option of UNSUPPORTED_OPTIONS) {
        if (options[option] !== undefined) {
            throw new HttpClientError(
                `Unsupported fetch HTTP client option: ${option}`,
                null,
                "ERR_UNSUPPORTED_HTTP_OPTION"
            );
        }
    }
}

function buildFetchTransportOptions(options: HttpClientOptions) {
    const fetchOptions: Pick<BunFetchRequestInit, "unix" | "proxy" | "tls"> = {};

    if (options.socketPath) {
        fetchOptions.unix = options.socketPath;
    }
    if (options.proxy) {
        fetchOptions.proxy = options.proxy;
    }
    const tls = { ...(options.tls || {}) };
    if (options.cert) {
        tls.cert = options.cert;
    }
    if (options.key) {
        tls.key = options.key;
    }
    if (options.ca) {
        tls.ca = options.ca;
    }
    if (options.rejectUnauthorized !== undefined) {
        tls.rejectUnauthorized = options.rejectUnauthorized;
    }
    if (Object.keys(tls).length > 0) {
        fetchOptions.tls = tls;
    }

    return fetchOptions;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NATIVE_REDIRECT_LIMIT = 126; // Last redirect count followed by Bun 1.5.0.
const ORIGIN_CREDENTIAL_HEADERS = ["Authorization", "Cookie", "Proxy-Authorization"];

async function fetchWithRedirects(
    url: string,
    init: BunFetchRequestInit & { method: string; headers: Headers },
    crossOriginHeaders: Headers,
    maxRedirects: number | undefined,
    preservePost: boolean
) {
    let { method, headers, body, signal, ...transport } = init;
    const limit = maxRedirects ?? NATIVE_REDIRECT_LIMIT;
    let crossedOrigin = false;

    for (let redirects = 0; redirects <= limit; redirects++) {
        const response = await fetch(url, { method, headers, body, signal, redirect: "manual", ...transport });
        if (!REDIRECT_STATUSES.has(response.status)) {
            return response;
        }

        const location = response.headers.get("location");
        if (!location && maxRedirects === undefined) {
            return response;
        }
        await response.body?.cancel().catch(() => undefined);
        if (!location || redirects === limit) {
            if (maxRedirects === undefined) {
                throw Object.assign(
                    new TypeError(
                        "TooManyRedirects: The response redirected too many times. For more information, pass `verbose: true` in the second argument to fetch()"
                    ),
                    { code: "TooManyRedirects" }
                );
            }
            throw new HttpClientError("max redirects exceeded", null, "ERR_FR_TOO_MANY_REDIRECTS");
        }

        if (
            method !== "GET" &&
            method !== "HEAD" &&
            (response.status === 303 ||
                ((response.status === 301 || response.status === 302) &&
                    (maxRedirects !== undefined || method === "POST")))
        ) {
            if (preservePost && method === "POST") {
                throw new HttpClientError(
                    "The endpoint redirected the POST to a GET. Use the final URL.",
                    null,
                    "ERR_POST_REDIRECT_TO_GET"
                );
            }
            method = "GET";
            body = undefined;
            headers.delete("Content-Type");
            headers.delete("Content-Length");
            if (maxRedirects === undefined) {
                for (const header of [
                    "Content-Encoding",
                    "Content-Language",
                    "Content-Location",
                    "Transfer-Encoding",
                ]) {
                    headers.delete(header);
                }
            }
        }

        let target: URL;
        try {
            target = new URL(location, url);
        } catch {
            throw new HttpClientError("Invalid redirect URL", null, "ERR_INVALID_REDIRECT");
        }

        if (target.protocol !== "http:" && target.protocol !== "https:") {
            throw new HttpClientError("Unsupported redirect URL protocol", null, "ERR_INVALID_REDIRECT");
        }

        if (target.origin !== new URL(url).origin) {
            if (body !== null && body !== undefined && body !== "") {
                throw new HttpClientError(
                    "Cross-origin redirect would resend the request body",
                    null,
                    "ERR_CROSS_ORIGIN_REDIRECT_BODY"
                );
            }
            if (body === "") {
                body = undefined;
            }
            crossedOrigin = true;
            headers = crossOriginHeaders;
            if (transport.tls) {
                delete transport.tls.cert;
                delete transport.tls.key;
                delete transport.tls.passphrase;
            }
        }
        if (crossedOrigin && (target.username || target.password)) {
            target.username = "";
            target.password = "";
        }
        url = target.href;
    }

    throw new HttpClientError("max redirects exceeded", null, "ERR_FR_TOO_MANY_REDIRECTS");
}

async function request(options: HttpClientOptions, preservePost = false): Promise<HttpClientResponse> {
    assertSupportedOptions(options);

    const method = (options.method || "GET").toUpperCase();
    const defaults = {
        ...defaultOptions.headers,
        ...(options.accept ? { Accept: options.accept } : {}),
    };
    const headers = new Headers({ ...defaults, ...options.headers });
    const crossOriginHeaders = new Headers(defaults);
    for (const name of Object.keys(options.headers ?? {})) {
        crossOriginHeaders.delete(name);
    }
    for (const name of ORIGIN_CREDENTIAL_HEADERS) {
        crossOriginHeaders.delete(name);
    }
    const url = resolveRequestUrl(options);
    const normalizedBody = normalizeBody(options.data ?? options.body, headers);
    const timeout = options.timeout ?? defaultOptions.timeout;
    const signal = options.signal || timeoutSignal(timeout);
    const transport = buildFetchTransportOptions(options);
    const body = method === "GET" || method === "HEAD" ? undefined : normalizedBody;
    const maxRedirects = Number.isInteger(options.maxRedirects) ? options.maxRedirects : undefined;

    let response: Response;
    let data: unknown;
    try {
        response = await fetchWithRedirects(
            url,
            { method, headers, body, signal, ...transport },
            crossOriginHeaders,
            maxRedirects,
            preservePost
        );
        data = await readResponse(response);
    } catch (error) {
        if (error instanceof HttpClientError) {
            throw error;
        }
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
            throw new HttpClientError(`timeout of ${timeout}ms exceeded`, null, "ECONNABORTED");
        }
        throw error instanceof Error ? redactHttpErrorUrls(error) : error;
    }

    const result: HttpClientResponse = {
        data,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        url: response.url,
        request: null,
    };

    const validateStatus = options.validateStatus || ((status) => status >= 200 && status < 300);
    if (!validateStatus(response.status)) {
        throw new HttpClientError(`Request failed with status code ${response.status}`, result);
    }

    return result;
}

const verb =
    (method: string, preservePost = false) =>
    (url: string, data?: unknown, options: HttpClientOptions = {}) =>
        request({ ...options, url, ...(data !== undefined ? { data } : {}), method }, preservePost);

const get = (url: string, options: HttpClientOptions = {}) => request({ ...options, url, method: "GET" });
const post = verb("POST", true);
const put = verb("PUT");

function isCancel(error: unknown) {
    if (typeof error !== "object" || error === null) {
        return false;
    }
    return ("name" in error && error.name === "AbortError") || ("code" in error && error.code === "ECONNABORTED");
}

export { HttpClientError, request, get, post, put, isCancel, setDefaults };
export default { request, get, post, put, isCancel, HttpClientError, setDefaults };
