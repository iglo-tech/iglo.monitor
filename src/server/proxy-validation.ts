import { CheckError, checkError } from "@/server/connection-error";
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

function normalizeProxyHost(value: unknown) {
    if (typeof value !== "string" || !value || value !== value.trim() || /\s/.test(value)) {
        throw new CheckError("Invalid proxy host");
    }

    if (value.startsWith("[") || value.endsWith("]")) {
        if (!(value.startsWith("[") && value.endsWith("]")) || isIP(value.slice(1, -1)) !== 6) {
            throw new CheckError("Invalid proxy host");
        }
        return value.slice(1, -1);
    }

    if (isIP(value)) {
        return value;
    }

    let parsed: URL;
    try {
        parsed = new URL(`http://${value}`);
    } catch {
        throw new CheckError("Invalid proxy host");
    }
    if (
        parsed.username ||
        parsed.password ||
        parsed.port ||
        parsed.pathname !== "/" ||
        parsed.search ||
        parsed.hash ||
        parsed.hostname !== value
    ) {
        throw new CheckError("Invalid proxy host");
    }

    const dnsName = value.endsWith(".") ? value.slice(0, -1) : value;
    if (
        dnsName.length > 253 ||
        /^[\d.]+$/.test(dnsName) ||
        !dnsName.split(".").every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))
    ) {
        throw new CheckError("Invalid proxy host");
    }
    return value;
}

function normalizeCredentials({ auth, username, password }: ProxyInput) {
    if (auth !== true && auth !== 1) {
        return { auth: false, username: null, password: null };
    }
    if (typeof username !== "string" || !username || typeof password !== "string" || !password) {
        throw new CheckError("Proxy username and password are required when authentication is enabled");
    }
    return { auth: true, username, password };
}

function validateProxyDefinition(proxy: ProxyInput | null | undefined): ProxyDefinition {
    const protocol = SUPPORTED_PROXY_PROTOCOLS.find((supported) => supported === proxy?.protocol);
    if (!proxy || protocol === undefined) {
        throw checkError`Unsupported proxy protocol "${proxy?.protocol}". Supported protocols are ${SUPPORTED_PROXY_PROTOCOLS.join(", ")}.`;
    }
    if (typeof proxy.port !== "number" || !Number.isInteger(proxy.port) || proxy.port < 1 || proxy.port > 65535) {
        throw new CheckError("Proxy port must be an integer between 1 and 65535");
    }

    return {
        protocol,
        ...normalizeCredentials(proxy),
        host: normalizeProxyHost(proxy.host),
        port: proxy.port,
        active: !(proxy.active === false || proxy.active === 0),
        default: proxy.default === true || proxy.default === 1,
    };
}

async function resolveCoreHttpProxy(
    store: Pick<SQLiteStoreContract, "getRow">,
    type: string,
    proxyID: unknown,
    userID: unknown,
    ignoreTls: unknown
) {
    if (!CORE_HTTP_MONITOR_TYPES.has(type) || proxyID === null || proxyID === undefined) {
        return null;
    }
    if (typeof proxyID !== "number" || !Number.isInteger(proxyID) || proxyID < 1) {
        throw new CheckError("Assigned proxy is unavailable for this monitor");
    }

    const proxy = await store.getRow(
        `SELECT protocol, host, port, auth, username, password, active, "default" FROM proxy
         WHERE id = ? AND user_id = ?`,
        [proxyID, userID]
    );
    if (!proxy) {
        throw new CheckError("Assigned proxy is unavailable for this monitor");
    }

    const validated = validateProxyDefinition(proxy);
    if (!validated.active) {
        throw new CheckError("Assigned proxy is inactive");
    }
    if (!["http", "https"].includes(validated.protocol)) {
        throw checkError`SOCKS proxy protocol "${validated.protocol}" is not supported by the Bun fetch HTTP client`;
    }
    if (ignoreTls && validated.protocol === "https") {
        throw new CheckError("Ignore TLS with an HTTPS proxy is not supported by the Bun fetch HTTP client");
    }
    return validated;
}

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
