import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CheckError, checkError } from "@/server/connection-error";
import { errorMessage } from "@/server/services/error-message";
import { isIP } from "node:net";

import type { SQLiteStoreContract } from "@/server/sqlite-store";

/** A proxy whose values are checked. */
export interface ProxyDefinition {
    readonly protocol: string;
    readonly host: string;
    readonly port: number;
    readonly auth: boolean;
    readonly username: string | null;
    readonly password: string | null;
    readonly active: boolean;
    readonly default: boolean;
}

/** As a client sends it or the database has it. */
export interface ProxyInput {
    readonly protocol?: unknown;
    readonly host?: unknown;
    readonly port?: unknown;
    readonly auth?: unknown;
    readonly username?: unknown;
    readonly password?: unknown;
    readonly active?: unknown;
    readonly default?: unknown;
}

const SUPPORTED_PROXY_PROTOCOLS = ["http", "https", "socks", "socks5", "socks5h", "socks4"];
const CORE_HTTP_MONITOR_TYPES = new Set(["http", "keyword", "json-query"]);

/** Why a proxy cannot be used. The cause is a `CheckError`, or what the database has thrown. */
export class ProxyUnusable extends Schema.TaggedError<ProxyUnusable>()("ProxyUnusable", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const unusable = (cause: unknown) => new ProxyUnusable({ message: errorMessage(cause), cause });
const refuse = (error: CheckError) => Effect.fail(unusable(error));

/** The host without the brackets of an IPv6 address, or null if it is not a host. */
function normalizeProxyHost(value: unknown) {
    if (typeof value !== "string" || !value || value !== value.trim() || /\s/.test(value)) {
        return null;
    }

    if (value.startsWith("[") || value.endsWith("]")) {
        const address = value.slice(1, -1);
        return value.startsWith("[") && value.endsWith("]") && isIP(address) === 6 ? address : null;
    }

    if (isIP(value)) {
        return value;
    }

    const parsed = URL.parse(`http://${value}`);
    if (
        !parsed ||
        parsed.username ||
        parsed.password ||
        parsed.port ||
        parsed.pathname !== "/" ||
        parsed.search ||
        parsed.hash ||
        parsed.hostname !== value
    ) {
        return null;
    }

    const dnsName = value.endsWith(".") ? value.slice(0, -1) : value;
    const isDnsName =
        dnsName.length <= 253 &&
        !/^[\d.]+$/.test(dnsName) &&
        dnsName.split(".").every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
    return isDnsName ? value : null;
}

/** The login, or null if a part of it is missing. */
function normalizeCredentials({ auth, username, password }: ProxyInput) {
    if (auth !== true && auth !== 1) {
        return { auth: false, username: null, password: null };
    }
    return typeof username === "string" && username && typeof password === "string" && password
        ? { auth: true, username, password }
        : null;
}

function validateProxyDefinition(proxy: ProxyInput | null | undefined): Effect.Effect<ProxyDefinition, ProxyUnusable> {
    const protocol = SUPPORTED_PROXY_PROTOCOLS.find((supported) => supported === proxy?.protocol);
    if (!proxy || protocol === undefined) {
        return refuse(
            checkError`Unsupported proxy protocol "${proxy?.protocol}". Supported protocols are ${SUPPORTED_PROXY_PROTOCOLS.join(", ")}.`
        );
    }
    if (typeof proxy.port !== "number" || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) {
        return refuse(new CheckError("Proxy port must be an integer between 1 and 65535"));
    }
    const credentials = normalizeCredentials(proxy);
    if (credentials === null) {
        return refuse(new CheckError("Proxy username and password are required when authentication is enabled"));
    }
    const host = normalizeProxyHost(proxy.host);
    if (host === null) {
        return refuse(new CheckError("Invalid proxy host"));
    }

    return Effect.succeed({
        protocol,
        ...credentials,
        host,
        port: proxy.port,
        active: !(proxy.active === false || proxy.active === 0),
        default: proxy.default === true || proxy.default === 1,
    });
}

const resolveCoreHttpProxy = Effect.fnUntraced(function* (
    store: Pick<SQLiteStoreContract, "getRow">,
    type: string,
    proxyID: unknown,
    userID: unknown,
    ignoreTls: unknown
) {
    if (!CORE_HTTP_MONITOR_TYPES.has(type) || proxyID === null || proxyID === undefined) {
        return null;
    }
    const unavailable = refuse(new CheckError("Assigned proxy is unavailable for this monitor"));
    if (typeof proxyID !== "number" || !Number.isInteger(proxyID) || proxyID < 1) {
        return yield* unavailable;
    }

    const proxy = yield* Effect.tryPromise({
        try: () =>
            store.getRow(
                `SELECT protocol, host, port, auth, username, password, active, "default" FROM proxy
                 WHERE id = ? AND user_id = ?`,
                [proxyID, userID]
            ),
        catch: unusable,
    });
    if (!proxy) {
        return yield* unavailable;
    }

    const validated = yield* validateProxyDefinition(proxy);
    if (!validated.active) {
        return yield* refuse(new CheckError("Assigned proxy is inactive"));
    }
    if (!["http", "https"].includes(validated.protocol)) {
        return yield* refuse(
            checkError`SOCKS proxy protocol "${validated.protocol}" is not supported by the Bun fetch HTTP client`
        );
    }
    if (ignoreTls && validated.protocol === "https") {
        return yield* refuse(
            new CheckError("Ignore TLS with an HTTPS proxy is not supported by the Bun fetch HTTP client")
        );
    }
    return validated;
});

function buildProxyFetchOption(proxy: ProxyDefinition) {
    const proxyUrl = new URL(`${proxy.protocol}://localhost`);
    proxyUrl.hostname = isIP(proxy.host) === 6 ? `[${proxy.host}]` : proxy.host;
    proxyUrl.port = String(proxy.port);
    if (!proxy.auth) {
        return proxyUrl.toString();
    }
    return {
        url: proxyUrl.toString(),
        headers: {
            "Proxy-Authorization": `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`,
        },
    };
}

export { SUPPORTED_PROXY_PROTOCOLS, buildProxyFetchOption, resolveCoreHttpProxy, validateProxyDefinition };
