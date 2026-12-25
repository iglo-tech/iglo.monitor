import { version } from "@/package-meta";
import { redactHttpErrorUrls } from "@/server/http-error-url";

/** The time limit of a request that sets none, in milliseconds. */
export const DEFAULT_TIMEOUT = 300_000;
export const USER_AGENT = `iglo.monitor/${version}`;

type TransportOptions = Pick<BunFetchRequestInit, "proxy" | "tls">;

export type HttpClientOptions = TransportOptions & {
    timeout?: number;
    headers?: Record<string, string>;
    /** It can be a stored setting of any type. What is not an HTTP address is refused. */
    url?: unknown;
    baseURL?: string;
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- A value can be a stored setting of any type, and is sent as text.
    params?: Record<string, unknown>;
    method?: string;
    accept?: string;
    body?: unknown;
    data?: unknown;
    signal?: AbortSignal | null;
    /** Ends the request as well, but does not replace the timeout. */
    interruption?: AbortSignal;
    socketPath?: string;
    cert?: Bun.TLSOptions["cert"];
    key?: Bun.TLSOptions["key"];
    ca?: Bun.TLSOptions["ca"];
    rejectUnauthorized?: boolean;
    maxRedirects?: number;
    validateStatus?: (status: number) => boolean;
};

export type HttpClientResponse = {
    data: unknown;
    status: number;
    statusText: string;
    headers: Headers;
    url: string;
    request: null;
};

const HEADER_NAME = /^[\w!#$%&'*+.^`|~-]+$/;

class HttpClientError extends Error {
    declare readonly response: HttpClientResponse | null;

    constructor(
        message: string,
        response: HttpClientResponse | null = null,
        readonly code: string | null = null
    ) {
        super(message);
        this.name = "HttpClientError";
        // Not enumerable: only for the caller.
        Object.defineProperty(this, "response", { value: response, enumerable: false });
    }
}

export function isHttpUrl(url: URL): boolean {
    return url.protocol === "http:" || url.protocol === "https:";
}

// "myhost:8080/path" parses as a URL with the scheme "myhost:". Treat it as an HTTP address, except for
// names that are schemes themselves.
const HOST_AND_PORT = /^\s*([\w.-]+):\d+(?=[/?#]|\s*$)/;
const RESERVED_SCHEMES = new Set([
    "about",
    "blob",
    "data",
    "file",
    "ftp",
    "http",
    "https",
    "javascript",
    "s3",
    "ws",
    "wss",
]);

function addDefaultScheme(input: string): string {
    const name = HOST_AND_PORT.exec(input)?.[1].toLowerCase();
    return name && !RESERVED_SCHEMES.has(name) ? `http://${input.trim()}` : input;
}

/** A stored setting can be a list. `URL` reads it as text, so a list with one full address is an address. */
function addressOfList(input: unknown): string {
    const parts: Array<unknown> = Array.isArray(input) ? input.flat(Infinity) : [];
    return parts.some((part) => typeof part === "object" && part !== null) ? "" : parts.join(",");
}

/** The URL that a request to an address uses, or null if it is not an HTTP address. */
export function parseHttpUrl(input: unknown, base?: string): URL | null {
    const url = URL.parse(typeof input === "string" ? addDefaultScheme(input) : addressOfList(input), base);
    return url && isHttpUrl(url) ? url : null;
}

/** The address of the notification proxy. Without a scheme it is an HTTP proxy. */
function parseProxy(proxy: string) {
    const hasScheme = proxy.includes("://") || URL.parse(proxy)?.host;
    const url = URL.parse(hasScheme ? proxy : `http://${proxy.trim()}`);
    // With an "@" behind the host, the host is a part of a login that is not encoded.
    if (!url?.host || (url.pathname + url.search + url.hash).includes("@")) {
        throw new HttpClientError(
            "The notification proxy must be a URL, for example http://proxy.example:3128, with an encoded login",
            null,
            "ERR_INVALID_PROXY_URL"
        );
    }
    return url;
}

function resolveRequestUrl(options: HttpClientOptions): URL {
    const url = parseHttpUrl(options.url || options.baseURL, options.baseURL);
    if (!url) {
        throw new HttpClientError("Request URL must use HTTP or HTTPS", null, "ERR_INVALID_HTTP_URL");
    }
    for (const [key, value] of Object.entries(options.params ?? {})) {
        if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
        }
    }
    return url;
}

function normalizeBody(body: unknown, headers: Headers): RequestInit["body"] {
    if (body === null || body === undefined) {
        return undefined;
    }
    // oxlint-disable-next-line @nkzw/no-instanceof -- Only `fetch` can encode these two, and only as real instances.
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

    // `fetch` would send "[object Object]".
    throw new HttpClientError("The request body does not match its content type", null, "ERR_UNSUPPORTED_REQUEST_BODY");
}

// oxlint-disable-next-line quality/no-unknown-returns -- An answer is any JSON or text. The caller reads what it needs.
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
// Apps Script serves the output of a processed request from a second origin.
// https://developers.google.com/apps-script/guides/content#redirects
const APPS_SCRIPT_ORIGIN = "https://script.google.com";
const APPS_SCRIPT_RESULT_ORIGIN = "https://script.googleusercontent.com";
const ORIGIN_CREDENTIAL_HEADERS = ["Authorization", "Cookie", "Proxy-Authorization"];

async function fetchWithRedirects(
    url: URL,
    init: BunFetchRequestInit & { method: string; headers: Headers },
    crossOriginHeaders: Headers,
    maxRedirects: number | undefined,
    isNotification: boolean
) {
    // `transport` must not keep the first `method`, `headers` and `body`: a redirect would send them again.
    // oxlint-disable-next-line prefer-const -- A second destructuring for the constants would leave them in `transport`.
    let { method, headers, body, signal, ...transport } = init;
    const limit = maxRedirects ?? NATIVE_REDIRECT_LIMIT;
    let crossedOrigin = false;
    let isAppsScriptResult = false;

    for (let redirects = 0; redirects <= limit; redirects++) {
        const response = await fetch(url, { method, headers, body, signal, redirect: "manual", ...transport });
        if (!REDIRECT_STATUSES.has(response.status)) {
            return response;
        }

        if (isAppsScriptResult) {
            throw new HttpClientError(
                "Apps Script redirected instead of returning a result. Check who has access to the web app.",
                null,
                "ERR_UNEXPECTED_REDIRECT"
            );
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

        const target = URL.parse(location, url);
        if (!target) {
            throw new HttpClientError("Invalid redirect URL", null, "ERR_INVALID_REDIRECT");
        }
        if (!isHttpUrl(target)) {
            throw new HttpClientError("Redirect URL must use HTTP or HTTPS", null, "ERR_INVALID_REDIRECT");
        }

        if (
            method !== "GET" &&
            method !== "HEAD" &&
            (response.status === 303 ||
                ((response.status === 301 || response.status === 302) &&
                    (maxRedirects !== undefined || method === "POST")))
        ) {
            isAppsScriptResult =
                isNotification &&
                response.status === 302 &&
                url.origin === APPS_SCRIPT_ORIGIN &&
                target.origin === APPS_SCRIPT_RESULT_ORIGIN;
            if (isNotification && !isAppsScriptResult) {
                throw new HttpClientError(
                    `The endpoint redirected the ${method} to a GET. Use the final URL.`,
                    null,
                    "ERR_REDIRECT_TO_GET"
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

        if (target.origin !== url.origin) {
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
        url = target;
    }

    throw new HttpClientError("max redirects exceeded", null, "ERR_FR_TOO_MANY_REDIRECTS");
}

function defaultHeaders(accept: string | undefined): Record<string, string> {
    const headers = { "User-Agent": USER_AGENT };
    return accept ? { ...headers, Accept: accept } : headers;
}

async function send(options: HttpClientOptions, isNotification: boolean): Promise<HttpClientResponse> {
    const method = (options.method || "GET").toUpperCase();
    const defaults = defaultHeaders(options.accept);
    // The error of `Headers` repeats the name.
    if (Object.keys(options.headers ?? {}).some((name) => !HEADER_NAME.test(name))) {
        throw new HttpClientError("Invalid header name", null, "ERR_INVALID_HEADER_NAME");
    }
    const headers = new Headers({ ...defaults, ...options.headers });
    const crossOriginHeaders = new Headers(defaults);
    for (const name of Object.keys(options.headers ?? {})) {
        if (name.toLowerCase() !== "user-agent") {
            crossOriginHeaders.delete(name);
        }
    }
    for (const name of ORIGIN_CREDENTIAL_HEADERS) {
        crossOriginHeaders.delete(name);
    }
    const url = resolveRequestUrl(options);
    const normalizedBody = normalizeBody(options.data ?? options.body, headers);
    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    const limit = options.signal || timeoutSignal(timeout);
    const { interruption } = options;
    const signal = interruption && limit ? AbortSignal.any([interruption, limit]) : (interruption ?? limit);
    const transport = buildFetchTransportOptions(options);
    if (isNotification && typeof transport.proxy === "string") {
        transport.proxy = parseProxy(transport.proxy).href;
    }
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
            isNotification
        );
        data = await readResponse(response);
    } catch (error) {
        if (error instanceof HttpClientError) {
            throw error;
        }
        if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
            throw new HttpClientError(`timeout of ${timeout}ms exceeded`, null, "ECONNABORTED");
        }
        // The error repeats what the proxy answered.
        if (error instanceof Error && "code" in error && error.code === "ERR_PROXY_TUNNEL") {
            const status = "status" in error && typeof error.status === "number" ? ` (HTTP ${error.status})` : "";
            throw new HttpClientError(`The proxy refused the connection${status}`, null, "ERR_PROXY_TUNNEL");
        }
        throw error instanceof Error ? redactHttpErrorUrls(error, !isNotification) : error;
    }

    const result: HttpClientResponse = {
        data,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        url: response.url,
        request: null,
    };

    // This is the answer of the proxy and not of the service, and it can repeat the login.
    if (isNotification && response.status === 407) {
        throw new HttpClientError("The proxy refused the request (HTTP 407)", null, "ERR_PROXY_REFUSED");
    }
    const validateStatus = options.validateStatus || ((status) => status >= 200 && status < 300);
    if (!validateStatus(response.status)) {
        throw new HttpClientError(`Request failed with status code ${response.status}`, result);
    }

    return result;
}

// oxlint-disable-next-line iglo/no-process-env -- `fetch` of Bun reads them from there too (docs/effect.md).
const variable = (name: string) => process.env[name] || process.env[name.toUpperCase()];

/** The proxies that the request of a notification can go through. */
function proxyAddresses(notificationProxy: string | undefined) {
    return (notificationProxy ? [notificationProxy] : [variable("http_proxy"), variable("https_proxy")]).filter(
        (address) => address !== undefined
    );
}

/** The proxies that a program started by the server finds in its environment, such as `https_proxy` or `ALL_PROXY`. */
const programProxies = () =>
    // oxlint-disable-next-line iglo/no-process-env -- The program gets the whole environment, not only the known names.
    Object.entries(process.env).flatMap(([name, address]) =>
        address && /^(?!no_)\w+_proxy$/i.test(name) ? [address] : []
    );

const request = (options: HttpClientOptions) => send(options, false);

// For notification providers: a redirect must not drop the payload, and errors omit URL paths, which often
// contain a token. Monitors that report on a user's URL call request().
const verb =
    (method: string) =>
    (url: unknown, data?: unknown, options: HttpClientOptions = {}) =>
        send({ ...options, url, data: data === undefined ? options.data : data, method }, true);

const get = (url: unknown, options: HttpClientOptions = {}) => send({ ...options, url, method: "GET" }, true);
const post = verb("POST");
const put = verb("PUT");

function isCancel(error: unknown) {
    if (typeof error !== "object" || error === null) {
        return false;
    }
    return ("name" in error && error.name === "AbortError") || ("code" in error && error.code === "ECONNABORTED");
}

export { HttpClientError, parseProxy, programProxies, proxyAddresses, request, get, post, put, isCancel };
export default { request, get, post, put, isCancel, HttpClientError };
