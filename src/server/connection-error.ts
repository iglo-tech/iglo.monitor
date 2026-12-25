import { inspect } from "node:util";
import { parse as parseOptions } from "@tediousjs/connection-string";
import { monitorPropertyColumns } from "@/db/schema/column-metadata";
import { HttpClientError } from "@/server/http-client";
import { PrivateText } from "@/server/private-text";

// The check takes longer the longer the text is, and a longer reason helps nobody.
const MAX_LENGTH = 10_000;
// Also check what follows the cut, so that no part of a secret is left before it.
const CHECKED_LENGTH = MAX_LENGTH + 1000;
const CODE =
    /\b(?:net::)?(?:status code:? \d{3}|ERR_[A-Z_]{3,40}|E[A-Z]{4,20}|EAI_[A-Z]{2,20}|(?:NJS|ORA|DPY)-\d{3,5})\b/;
const PRIVATE_OPTION = /pass|pwd|secret|token|key|auth|sig|cert|code/i;
const PRIVATE_FIELD =
    /pass|pwd|secret|token|key(?!word|board)|auth(?!or(?!i))|signature|certificate|cookie|session|credential|(?:^|[^a-z])(?:sig|cert)(?![a-z])/i;
// A name with its value in a text: a=b, a: "b" or a: Bearer b. A pattern must start at one place per name only.
const FIELD =
    /(?<![\w.[\]-])([\w.[\]-]{1,100})["']?\s*[:=]\s*(?:"([^"]*)"|'([^']*)'|(?:(?:bearer|basic|token)\s+)?([^\s"'&<>,;]+))/gi;
const ELEMENT = /<(?:[\w.-]{1,100}:)?([\w.-]{1,100})(?:\s[^<>]*)?>([^<>]*)/g;
const PUBLIC_HEADER = /^(accept|content|cache|user-agent|host$|origin$|referer$|connection$|pragma$)/i;

const HIDDEN = "[hidden]";
// The value of an option such as TrustServerCertificate.
const SWITCH = /^[\s"'{}]*(true|false|yes|no)[\s"'{}]*$/i;
const PASSWORD_OPTION = /pass|pwd|secret/i;
// An option that can have an "&" in its value that is not encoded. Others, such as authSource or sslkey, end at it.
const OPEN_OPTION = /pass|pwd|secret|token|(?<!ssl)key(?!_?file)|sig(?!nal)|auth(?!source|mechanism)|code/i;
// A switch in the query of an address, with the options after it.
const SWITCH_IN_QUERY = /^\s*(true|false|yes|no)&/i;
const WEB = /^(https?|wss?)$/i;
const WEB_HOST = /^(?:localhost|[^:.]*\.[^:]*|\[[\da-f:.]+\])(?::\d*)?$/i;
// Enough to recognize a secret that starts before the cut of an excerpt.
const AFTER_CUT = 100;

/** The start of a longer text, with what follows, so that no part of a secret is left at the cut. */
export class Excerpt {
    readonly #shown: string;
    readonly #checked: string;

    constructor(text: string, length: number, end = "...") {
        this.#shown = text.slice(0, length) + end;
        this.#checked = text.slice(0, length + AFTER_CUT);
    }

    static is(value: unknown): value is Excerpt {
        return typeof value === "object" && value !== null && #shown in value;
    }

    describe(secrets: PrivateText) {
        return secrets.isIn(this.#checked) ? HIDDEN : this.#shown;
    }

    toString() {
        return this.#shown;
    }
}

const textOf = (value: unknown) => (value instanceof Error ? value.message : String(value));

/**
 * A failure with a text of our own. The text is always shown. What was inserted into it can come from a server or a
 * setting, so it is checked.
 *
 * `message` has the raw text with everything in it. Only `describe` hides what is private, so format an error with
 * `describeConnectionError` before it is stored. The log does not know the settings, so it hides all that was inserted.
 */
export class CheckError extends Error {
    readonly #texts: ReadonlyArray<string>;
    readonly #inserted: ReadonlyArray<unknown>;

    constructor(text: string | ReadonlyArray<string>, inserted: ReadonlyArray<unknown> = []) {
        const texts = typeof text === "string" ? [text] : text;
        super(texts.map((part, index) => part + (index < inserted.length ? textOf(inserted[index]) : "")).join(""));
        this.#texts = texts;
        this.#inserted = inserted;
    }

    describe(secrets: PrivateText, host?: string) {
        const shown = this.#inserted.map((value) => {
            if (value instanceof Error) {
                return describeConnectionError(value, secrets, host);
            }
            if (Excerpt.is(value)) {
                return value.describe(secrets);
            }
            return visibleText(String(value), secrets) ?? HIDDEN;
        });
        return this.#texts.map((part, index) => part + (shown[index] ?? "")).join("");
    }

    /** The stack with our own words only. */
    get logText() {
        const { message, stack = "" } = this;
        // The message can have lines in it that look like a place, so the places start after the whole message.
        const header = `: ${message}\n`;
        const start = stack.indexOf(header);
        const places = start === -1 ? "" : stack.slice(start + header.length - 1);
        return `${this.name}: ${this.#texts.join(HIDDEN)}${places}`;
    }

    [inspect.custom]() {
        return this.logText;
    }
}

/** A `CheckError` from a template: checkError`Unexpected answer: ${answer}` */
export const checkError = (texts: TemplateStringsArray, ...inserted: Array<unknown>) => new CheckError(texts, inserted);

/** The text of a successful check, with the same check of what is inserted: checkedText(monitor)`Got ${answer}` */
export const checkedText =
    (monitor: unknown) =>
    (texts: TemplateStringsArray, ...inserted: Array<unknown>) =>
        new CheckError(texts, inserted).describe(secretsOfMonitor(monitor));

/** How a setting of a monitor is read for what an error must not show. */
type Reading =
    /** The whole value authorizes. */
    | "secret"
    /** The same, and it counts also when it is very short. */
    | "password"
    /** An address that can have a login in it. */
    | "address"
    /** A body in which a name tells what is private. */
    | "named"
    | "headers"
    | "login"
    /** Not for everyone, but it does not authorize. */
    | "public";

/** The settings that only the owner of a monitor may read. Names as in the `monitor` table. */
export const SENSITIVE_SETTINGS = {
    headers: "headers",
    body: "named",
    grpcBody: "named",
    grpcMetadata: "named",
    basic_auth_user: "public",
    basic_auth_pass: "password",
    oauth_client_id: "public",
    oauth_client_secret: "password",
    oauth_token_url: "address",
    oauth_scopes: "public",
    oauth_audience: "public",
    oauth_auth_method: "public",
    bearer_token: "secret",
    gamedigToken: "secret",
    pushToken: "secret",
    databaseConnectionString: "address",
    radiusUsername: "public",
    radiusPassword: "password",
    radiusSecret: "password",
    snmpV3Username: "public",
    mqttUsername: "public",
    mqttPassword: "password",
    mqttWebsocketPath: "secret",
    authWorkstation: "public",
    authDomain: "public",
    tlsCa: "public",
    tlsCert: "public",
    tlsKey: "secret",
    kafkaProducerSaslOptions: "login",
    rabbitmqUsername: "public",
    rabbitmqPassword: "password",
} satisfies Record<string, Reading>;

/** Everyone may read these, but they can have a login in them. */
const ADDRESSES = ["hostname", "url", "grpcUrl", "grpc_url"];

// oxlint-disable-next-line quality/no-unknown-returns -- A setting of any shape is read by its run-time type.
const field = (value: unknown, name: string): unknown =>
    // oxlint-disable-next-line quality/no-reflect-get -- A model has its settings behind accessors.
    typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

const addCredential = (secrets: PrivateText, value: unknown) => secrets.addSetting(value, "", true);

/** Other values such as v1 are often a part of an ordinary message, so only a password counts when it is that short. */
function addPassword(secrets: PrivateText, value: unknown) {
    addCredential(secrets, value);
    if (typeof value === "string" || typeof value === "number") {
        secrets.addShortValue(String(value));
    }
}

const addNamedValue = (secrets: PrivateText, name: string, value: unknown) =>
    (PASSWORD_OPTION.test(name) ? addPassword : addCredential)(secrets, value);

const isPrivateOption = (name: string, value: string) => PRIVATE_OPTION.test(name) && !SWITCH.test(value);

/** The options of a SQL Server connection string as its driver reads them, without the quotes around a value. */
function readOptions(text: string) {
    try {
        return Array.from(parseOptions(text));
    } catch {
        return [];
    }
}

/**
 * The part of an address that its driver takes for the host, if there is an "@" after it. Then it can be a piece of a
 * password with special characters that are not encoded. The address can also be right, with the "@" in a database name
 * or an option, so it is not refused.
 */
function doubtfulHost(address: string) {
    const [, scheme = "", written = ""] = /^([a-z][\w+.-]*):\/\/([^]*)$/i.exec(address.trim()) ?? [];
    const isWeb = WEB.test(scheme);
    // The driver of a web address reads a backslash as a slash.
    const [, authority = "", rest = ""] =
        /^([^/?#]*)([^]*)$/.exec(isWeb ? written.replaceAll("\\", "/") : written) ?? [];
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    // The path and the query of a page often have an "@" in them.
    const isPage = isWeb && (!authority.includes("@") || (WEB_HOST.test(host) && hasOnlyInOptions(rest)));
    return rest.includes("@") && !isPage ? host : undefined;
}

/** Whether each "@" after the host is in the value of an option of the query. */
const hasOnlyInOptions = (rest: string) => {
    const [, query = ""] = /^\/[^?#@]*\?([^]*)$/.exec(rest) ?? [];
    return query !== "" && query.split(/[&#]/).every((pair) => !pair.includes("@") || /^[^=@]+=/.test(pair));
};

/**
 * The options after the "?" of an address. For an address that is in an option itself, only their names are read:
 * going deeper would take very long for a long chain of addresses.
 */
function addQuery(secrets: PrivateText, query: string, isInOption: boolean) {
    let secretName = "";
    let hasOpenOption = false;
    let position = 0;
    for (const pair of query.split("&")) {
        const equals = pair.indexOf("=");
        const name = pair.slice(0, Math.max(0, equals));
        const value = pair.slice(equals + 1);
        if (equals === -1 && secretName !== "") {
            addNamedValue(secrets, secretName, value);
        } else if (isPrivateOption(name, value)) {
            secretName = name;
            addNamedValue(secrets, name, value);
        } else if (equals !== -1 && !isInOption) {
            addFields(secrets, new URLSearchParams(`value=${value}`).get("value"), true);
        }
        if (!hasOpenOption && OPEN_OPTION.test(name) && isPrivateOption(name, value)) {
            hasOpenOption = true;
            addNamedValue(secrets, name, query.slice(position + equals + 1));
        }
        position += pair.length + 1;
    }
}

/** Adds what authorizes in a connection string: the password, options that name a secret, or all of it if it has no host. */
function addConnection(secrets: PrivateText, text: string, isInOption = false) {
    const [, scheme = "", rest = ""] = /^(?:([a-z][\w+.-]*):\/\/)?([^]*)$/i.exec(text.trim()) ?? [];
    // A question mark before the host belongs to the password.
    const [authority = ""] = rest.split("/", 1);
    const mark = authority.indexOf("?");
    const isInPassword = authority.slice(0, mark).includes(":") && authority.indexOf("@") > mark && mark !== -1;
    const [address = "", query = ""] = isInPassword
        ? [rest, rest.slice(rest.lastIndexOf("@")).split(/\?([^]*)/)[1]]
        : rest.split(/\?([^]*)/);
    const at = address.lastIndexOf("@");
    if (at !== -1) {
        const login = address.slice(0, at);
        const colon = login.indexOf(":");
        if (colon === -1) {
            addCredential(secrets, login);
        } else {
            addPassword(secrets, login.slice(colon + 1));
        }
        if (colon === -1 && login.includes("/")) {
            addPassword(secrets, login.slice(login.indexOf("/") + 1));
        }
    } else if (scheme !== "" && !URL.canParse(text.trim()) && !rest.includes("=")) {
        addCredential(secrets, rest);
    }
    const host = doubtfulHost(text);
    if (host !== undefined) {
        secrets.addHost(host);
        const login = rest.slice(0, rest.lastIndexOf("@"));
        for (const piece of login.slice(login.indexOf(":") + 1).split(/[@:/?#&\\]/)) {
            addPassword(secrets, piece);
        }
    }
    for (const [name, value] of scheme === "" && rest.includes("=") ? readOptions(text) : []) {
        if (isPrivateOption(name, value)) {
            addNamedValue(secrets, name, value);
        }
    }
    // Also after the parser, which gives up on a malformed text and keeps only the last of several equal names.
    const isPairs = scheme === "" && rest.includes(";") && rest.includes("=");
    addQuery(secrets, query, isInOption);
    for (const pair of rest.split(";")) {
        const equals = pair.indexOf("=");
        const mark = pair.lastIndexOf("?", equals);
        const name = pair.slice(mark + 1, equals);
        const value = pair.slice(equals + 1);
        // These were read above, without the options after them.
        const isRead =
            (mark !== -1 && !OPEN_OPTION.test(name)) || (SWITCH_IN_QUERY.test(value) && !PASSWORD_OPTION.test(name));
        if (equals !== -1 && isPrivateOption(pair.slice(0, equals), value) && !isRead) {
            addNamedValue(secrets, name, value);
        } else if (equals === -1 && isPairs) {
            // The rest of a value that has the separator in it.
            addPassword(secrets, pair);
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

function addNamed(secrets: PrivateText, value: unknown, isPublic: (name: string) => boolean) {
    for (const [name, item] of Object.entries(parse(value))) {
        if (!isPublic(name)) {
            addNamedValue(secrets, name, item);
        }
    }
}

/** Adds the values in a text of which the name tells that they are private. */
function addNamesIn(secrets: PrivateText, text: string, isInOption: boolean) {
    const elements = text.replaceAll("<![CDATA[", "").replaceAll("]]>", "").matchAll(ELEMENT);
    for (const [, name = "", ...values] of [...elements, ...text.matchAll(FIELD)]) {
        if (PRIVATE_FIELD.test(name)) {
            addNamedValue(secrets, name, values.find(Boolean));
        }
    }
    for (const word of text.includes("://") ? text.split(/[\s"'<>]+/) : []) {
        if (word.includes("://")) {
            addConnection(secrets, word, isInOption);
        }
    }
}

// A plain name and a value. The equals signs at the end of a base64 text are neither.
const isForm = (text: string) => /^[\w.[\]%-]+=[^=&]/.test(text) && !/[\s<>]/.test(text);

const isPrivateName = (value: unknown) => typeof value === "string" && value.length <= 100 && PRIVATE_FIELD.test(value);

/** The same for JSON. Other values do not count, so that ordinary text stays visible. */
function addFields(secrets: PrivateText, json: unknown, isInOption = false) {
    const rest: Array<unknown> = [json];
    while (rest.length > 0) {
        const value = rest.pop();
        if (typeof value === "string") {
            const nested = parse(value);
            if (Object.keys(nested).length > 0) {
                rest.push(nested);
            } else {
                addNamesIn(secrets, value, isInOption);
            }
        } else if (typeof value === "object" && value !== null) {
            // A list of pairs has the name in a field of its own.
            const isPair = "value" in value;
            const entries = Object.entries(value);
            const pairName: unknown =
                isPair && entries.find(([name, item]) => name !== "value" && isPrivateName(item))?.[1];
            for (const [name, item] of entries) {
                if (name === "value" ? Boolean(pairName) : PRIVATE_FIELD.test(name) && !(isPair && name === "key")) {
                    addNamedValue(secrets, name === "value" ? String(pairName) : name, item);
                } else {
                    rest.push(item);
                }
            }
        }
    }
}

/** JSON and forms are read by their names. In another format a name can be missed, so there every longer text counts. */
function addBody(secrets: PrivateText, body: unknown) {
    if (typeof body !== "string") {
        return;
    }
    const json = parse(body);
    if (Object.keys(json).length > 0) {
        addFields(secrets, json);
    } else if (isForm(body.trim())) {
        const pairs = Array.from(new URLSearchParams(body.trim()), ([name, value]) => ({ name, value }));
        addFields(secrets, pairs);
    } else {
        secrets.addSetting(body);
        addNamesIn(secrets, body, false);
    }
}

const READERS: Record<Reading, (secrets: PrivateText, value: unknown) => void> = {
    secret: addCredential,
    password: addPassword,
    address: (secrets, value) => typeof value === "string" && addConnection(secrets, value),
    named: addBody,
    headers: (secrets, value) => addNamed(secrets, value, (name) => PUBLIC_HEADER.test(name)),
    login: (secrets, value) => addNamed(secrets, value, (name) => name === "mechanism" || name === "username"),
    public: () => {},
};

/** What an error of a monitor must not show. */
export function secretsOfMonitor(monitor: unknown, memory?: unknown) {
    const nodes = ["rabbitmqNodes", "rabbitmq_nodes"].flatMap((name): Array<unknown> =>
        Object.values(parse(field(monitor, name)))
    );
    const secrets = secretsOfConnections(...ADDRESSES.map((name) => field(monitor, name)), ...nodes);
    for (const [name, reading] of Object.entries(SENSITIVE_SETTINGS)) {
        READERS[reading](secrets, field(monitor, name));
        // A rewritten type reads the monitor by the names of its columns.
        const column = monitorPropertyColumns[name];
        if (column !== undefined) {
            READERS[reading](secrets, field(monitor, column));
        }
    }
    // A check adds these two while it runs.
    addCredential(secrets, field(field(monitor, "oauthAccessToken"), "access_token"));
    // A rewritten type keeps its token in the memory of the running monitor.
    addCredential(secrets, field(field(memory, "oauthAccessToken"), "access_token"));
    const proxy = field(monitor, "proxyInUse");
    addCredential(secrets, field(proxy, "username"));
    addPassword(secrets, field(proxy, "password"));
    return secrets;
}

/** The host and port of an address, or nothing if it cannot be read or can be a part of a password. */
export function hostOf(address: unknown) {
    if (typeof address !== "string" || doubtfulHost(address) !== undefined) {
        return undefined;
    }
    const host = URL.parse(address)?.host;
    return host === "" ? undefined : host;
}

/** The text without what is too long, or nothing if it has a secret in it. */
function visibleText(whole: string, secrets: PrivateText) {
    const text = whole.slice(0, CHECKED_LENGTH);
    if (secrets.isIn(text)) {
        return undefined;
    }
    return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text;
}

/**
 * The reason of a failure. A driver or a server wrote it, so if it has a secret in it, only the host and the error code
 * are left.
 */
export function describeConnectionError(error: unknown, secrets: PrivateText, host?: string): string {
    if (error instanceof CheckError) {
        return error.describe(secrets, host);
    }
    if (error instanceof HttpClientError) {
        return error.message;
    }
    const message = typeof error === "string" ? error : field(error, "message");
    const text = typeof message === "string" ? message : "";
    const visible = visibleText(text, secrets);
    if (visible !== undefined) {
        return visible;
    }
    const ownCode = field(error, "code");
    const code = [ownCode, CODE.exec(text.slice(0, CHECKED_LENGTH))?.[0]].find(
        (item) => typeof item === "number" || (typeof item === "string" && isCode(item) && !secrets.isIn(item))
    );
    return `Connection${host === undefined ? "" : ` to ${host}`} failed${code === undefined ? "" : ` (${String(code)})`}`;
}
