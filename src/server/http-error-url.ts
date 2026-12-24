const HTTP_URL = /https?:\/\/[^\s"<>]+/gi;
const URL_PARTS = /^(https?:\/\/)([^/?#\\]+)([^?#]*)/i;
const HOST_AND_PORT = /^(?:\[[\da-f:.]+\]|[^:[\]]+)(?::\d+)?$/i;
const TRAILING_PUNCTUATION = "),.:;!'`\\";
const MALFORMED_URL = "[malformed URL]";

function redactHttpUrls(text: string, keepPath: boolean): string {
    return text.replaceAll(HTTP_URL, (candidate) => {
        let end = candidate.length;
        while (end > 0 && TRAILING_PUNCTUATION.includes(candidate[end - 1])) {
            end--;
        }
        if (/^https?:\/\/$/i.test(candidate)) {
            return candidate;
        }
        const parts = URL_PARTS.exec(candidate.slice(0, end));
        if (!parts) {
            return MALFORMED_URL;
        }
        const [, scheme, authority, path] = parts;
        const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
        if (!HOST_AND_PORT.test(hostAndPort)) {
            return MALFORMED_URL;
        }
        return scheme + hostAndPort + (keepPath ? path : "") + candidate.slice(end);
    });
}

const REDACTED_KEYS = ["message", "stack", "path", "cause", "errors"];

// oxlint-disable-next-line quality/no-reflect-get, quality/no-unknown-returns -- Any field of an error is redacted by its run-time type.
const readField = (error: Error, key: string): unknown => Reflect.get(error, key);

function canReplace(error: Error, key: string): boolean {
    const own = Object.getOwnPropertyDescriptor(error, key);
    return own ? Boolean(own.configurable) : Object.isExtensible(error);
}

// oxlint-disable-next-line quality/no-unknown-returns -- Returns a value of the kind it gets, without the URL details.
function redactValue(value: unknown, keepPath: boolean, seen: Map<unknown, unknown>): unknown {
    if (typeof value === "string") {
        return redactHttpUrls(value, keepPath);
    }
    if (value instanceof Error) {
        return redactError(value, keepPath, seen);
    }
    if (!Array.isArray(value)) {
        return value;
    }
    const known = seen.get(value);
    if (known) {
        return known;
    }
    const items: Array<unknown> = [];
    seen.set(value, items);
    for (const item of value) {
        items.push(redactValue(item, keepPath, seen));
    }
    // oxlint-disable-next-line quality/no-known-value-widening -- See above: an array for an array.
    return items;
}

function redactError(error: Error, keepPath: boolean, seen: Map<unknown, unknown>): Error {
    const known = seen.get(error);
    if (known instanceof Error) {
        return known;
    }
    const keys = REDACTED_KEYS.filter((key) => key in error);
    // A frozen error cannot change, so its details move to a copy.
    const target = keys.every((key) => canReplace(error, key))
        ? error
        : Object.assign(new Error(error.message), { name: error.name, code: readField(error, "code") });
    seen.set(error, target);

    for (const key of keys) {
        const value = redactValue(readField(error, key), keepPath, seen);
        const enumerable = Boolean(Object.prototype.propertyIsEnumerable.call(error, key));
        Object.defineProperty(target, key, { value, configurable: true, writable: true, enumerable });
    }
    return target;
}

/** Copies what can be read from an error whose accessors throw. */
function genericCopy(error: Error, keepPath: boolean): Error {
    const message: unknown = Object.getOwnPropertyDescriptor(error, "message")?.value;
    const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
    const copy = new Error(typeof message === "string" ? redactHttpUrls(message, keepPath) : "HTTP request failed");
    return code === undefined ? copy : Object.assign(copy, { code });
}

/** Removes userinfo, query and fragment from HTTP URLs in an error, and the path unless it is kept. */
export function redactHttpErrorUrls(error: Error, keepPath: boolean): Error {
    try {
        return redactError(error, keepPath, new Map());
    } catch {
        return genericCopy(error, keepPath);
    }
}

/** An address in quotes, which can have spaces in it, or up to the next space. */
const ADDRESS = /(?<=(["'`]))([a-z][a-z\d+.-]{0,30}):\/\/((?:\\.|[^\n\\])*?)\1|([a-z][a-z\d+.-]{0,30}):\/\/(\S*)/gi;
const WEB_SCHEME = /^(?:https?|wss?)$/i;
const HIDDEN_LOGIN = "[hidden]";
const PLAIN_HOST = /^(?:\[[^\]]*\]|[^:@]*)(?::\d*)?$/;

function withoutLogin(scheme: string, address: string) {
    const end = address.search(/[/?#]/);
    const authority = end === -1 ? address : address.slice(0, end);
    // A page often has an "@" in its path.
    const isInAuthority = WEB_SCHEME.test(scheme) && (authority.includes("@") || PLAIN_HOST.test(authority));
    const at = (isInAuthority ? authority : address).lastIndexOf("@");
    // What is cut can also have the host in it, if the login has special characters that are not encoded.
    return at > authority.length || address.slice(0, at) === HIDDEN_LOGIN
        ? HIDDEN_LOGIN + address.slice(at)
        : address.slice(at + 1);
}

/** A text for the log: no address in it has a login, and no HTTP address has a query or a fragment. */
export function redactAddresses(text: string): string {
    if (!text.includes("://")) {
        return text;
    }
    const withoutLogins = text.replaceAll(
        ADDRESS,
        (_match, quote: string | undefined, quotedScheme: string, quoted: string, scheme: string, address: string) =>
            quote === undefined
                ? `${scheme}://${withoutLogin(scheme, address)}`
                : `${quotedScheme}://${withoutLogin(quotedScheme, quoted)}${quote}`
    );
    return redactHttpUrls(withoutLogins, true);
}
