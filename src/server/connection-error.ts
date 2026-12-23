import { HttpClientError } from "@/server/http-client";
import { PrivateText } from "@/server/private-text";

// The check takes longer the longer the text is, and a longer reason helps nobody.
const MAX_LENGTH = 10_000;
// Also check what follows the cut, so that no part of a secret is left before it.
const CHECKED_LENGTH = MAX_LENGTH + 1000;
const CODE =
    /\b(?:net::)?(?:status code:? \d{3}|ERR_[A-Z_]{3,40}|E[A-Z]{4,20}|EAI_[A-Z]{2,20}|(?:NJS|ORA|DPY)-\d{3,5})\b/;
const PRIVATE_OPTION = /pass|pwd|secret|token|key|auth|sig|cert|code/i;
const PUBLIC_HEADER = /^(accept|content|cache|user-agent|host$|origin$|referer$|connection$|pragma$)/i;

/** A failure with a text of our own, or one that is already checked. It is shown as it is. */
export class CheckError extends Error {}

/** The settings of a monitor that authorize it. Names as in the `monitor` table. */
const CREDENTIALS = [
    "basic_auth_pass",
    "bearer_token",
    "oauth_client_secret",
    "mqttPassword",
    "radiusPassword",
    "radiusSecret",
    "rabbitmqPassword",
    "tlsKey",
];
const ADDRESSES = ["databaseConnectionString", "hostname", "url", "grpcUrl", "oauth_token_url"];

// oxlint-disable-next-line quality/no-unknown-returns -- A setting of any shape is read by its run-time type.
const field = (value: unknown, name: string): unknown =>
    // oxlint-disable-next-line quality/no-reflect-get -- A model has its settings behind accessors.
    typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

const addCredential = (secrets: PrivateText, value: unknown) => secrets.addSetting(value, "", true);

/** Adds what authorizes in a connection string: the password, options that name a secret, or all of it if it has no host. */
function addConnection(secrets: PrivateText, text: string) {
    const [, scheme = "", rest = ""] = /^(?:([a-z][\w+.-]*):\/\/)?([^]*)$/i.exec(text.trim()) ?? [];
    const [address = "", query = ""] = rest.split(/\?([^]*)/);
    const at = address.lastIndexOf("@");
    if (at !== -1) {
        const login = address.slice(0, at);
        const colon = login.indexOf(":");
        addCredential(secrets, colon === -1 ? login : login.slice(colon + 1));
    } else if (scheme !== "" && !URL.canParse(text.trim()) && !rest.includes("=")) {
        addCredential(secrets, rest);
    }
    for (const pair of [...query.split("&"), ...rest.split(";")]) {
        const equals = pair.indexOf("=");
        if (equals !== -1 && PRIVATE_OPTION.test(pair.slice(0, equals))) {
            addCredential(secrets, pair.slice(equals + 1));
        } else if (equals === -1 && scheme === "" && rest.includes(";") && rest.includes("=")) {
            // The rest of a value that has the separator in it.
            addCredential(secrets, pair);
        }
    }
}

function parse(text: unknown) {
    try {
        const value: unknown = typeof text === "string" ? JSON.parse(text) : undefined;
        return typeof value === "object" && value !== null ? value : {};
    } catch {
        return {};
    }
}

const isCode = (text: string) => /^[\w: -]{1,60}$/.test(text);

/** What an error of these connection strings must not show. The host and the user name are not private. */
export function secretsOfConnections(...connections: Array<unknown>) {
    const secrets = new PrivateText();
    for (const connection of connections) {
        if (typeof connection === "string") {
            addConnection(secrets, connection);
        }
    }
    return secrets;
}

/** What an error of an address must not show, where the path can be a key as well. */
export function secretsOfAddress(address: unknown) {
    const secrets = secretsOfConnections(address);
    addCredential(secrets, address);
    return secrets;
}

/** What an error of a monitor must not show. */
export function secretsOfMonitor(monitor: unknown) {
    const nodes: Array<unknown> = Object.values(parse(field(monitor, "rabbitmqNodes")));
    const secrets = secretsOfConnections(...ADDRESSES.map((name) => field(monitor, name)), ...nodes);
    for (const name of CREDENTIALS) {
        addCredential(secrets, field(monitor, name));
    }
    for (const [name, value] of Object.entries(parse(field(monitor, "headers")))) {
        if (!PUBLIC_HEADER.test(name)) {
            addCredential(secrets, value);
        }
    }
    for (const [name, value] of Object.entries(parse(field(monitor, "kafkaProducerSaslOptions")))) {
        if (name !== "mechanism" && name !== "username") {
            addCredential(secrets, value);
        }
    }
    return secrets;
}

/** The host and port of an address, or nothing if it cannot be read. */
export function hostOf(address: unknown) {
    const host = typeof address === "string" ? URL.parse(address)?.host : undefined;
    return host === "" ? undefined : host;
}

/**
 * The reason of a failure. A driver or a server wrote it, so if it has a secret in it, only the host and the error code
 * are left.
 */
export function describeConnectionError(error: unknown, secrets: PrivateText, host?: string) {
    if (error instanceof CheckError || error instanceof HttpClientError) {
        return error.message;
    }
    const message = typeof error === "string" ? error : field(error, "message");
    const text = typeof message === "string" ? message.slice(0, CHECKED_LENGTH) : "";
    if (!secrets.isIn(text)) {
        return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text;
    }
    const ownCode = field(error, "code");
    const code = [ownCode, CODE.exec(text)?.[0]].find(
        (item) => typeof item === "number" || (typeof item === "string" && isCode(item) && !secrets.isIn(item))
    );
    return `Connection${host === undefined ? "" : ` to ${host}`} failed${code === undefined ? "" : ` (${String(code)})`}`;
}
