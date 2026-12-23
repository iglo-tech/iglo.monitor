// @ts-nocheck
import { args } from "@/server/args";

// If host is omitted, the server will accept connections on the unspecified IPv6 address (::) when IPv6 is available and the unspecified IPv4 address (0.0.0.0) otherwise.
// Dual-stack support for (::)
// Also read HOST if not FreeBSD, as HOST is a system environment variable in FreeBSD
const isFreeBSD = /^freebsd/.test(process.platform);

const hostEnv = isFreeBSD ? null : process.env.HOST;
const hostname = args.host || process.env.IGLO_MONITOR_HOST || hostEnv;

const port = [args.port, process.env.IGLO_MONITOR_PORT, process.env.PORT, 3001]
    .map((portValue) => parseInt(portValue))
    .find((portValue) => !isNaN(portValue));

// An empty argument is kept, so that the listener rejects it. An empty variable counts as not set.
const sslKey = args["ssl-key"] ?? (process.env.IGLO_MONITOR_SSL_KEY || process.env.SSL_KEY || undefined);
const sslCert = args["ssl-cert"] ?? (process.env.IGLO_MONITOR_SSL_CERT || process.env.SSL_CERT || undefined);
const sslKeyPassphrase =
    args["ssl-key-passphrase"] ??
    (process.env.IGLO_MONITOR_SSL_KEY_PASSPHRASE || process.env.SSL_KEY_PASSPHRASE || undefined);

const isSSL = sslKey && sslCert;

/**
 * Get the local WebSocket URL
 * @returns {string} The local WebSocket URL
 */
function getLocalWebSocketURL() {
    const protocol = isSSL ? "wss" : "ws";
    const host = hostname || "localhost";
    return `${protocol}://${host}:${port}`;
}

const localWebSocketURL = getLocalWebSocketURL();

const demoMode = args["demo"] || false;

export { hostname, port, sslKey, sslCert, sslKeyPassphrase, isSSL, localWebSocketURL, demoMode };

export default { args, hostname, port, sslKey, sslCert, sslKeyPassphrase, isSSL, localWebSocketURL, demoMode };
