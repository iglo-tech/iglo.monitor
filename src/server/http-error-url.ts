const HTTP_URL = /(?:https?|wss?):\/\/[^\s"<>]+/gi;
const URL_PARTS = /^((?:https?|wss?):\/\/)([^/?#\\]+)([^?#]*)/i;
const HOST_AND_PORT = /^(?:\[[\da-f:.]+\]|[^:[\]]+)(?::\d+)?$/i;
const TRAILING_PUNCTUATION = "),.:;!'`\\";
const MALFORMED_URL = "[malformed URL]";
const HIDDEN = "[hidden]";
const WEB_SCHEME = /(?:https?|wss?):\/\//i;

function redactHttpUrls(text: string, keepPath: boolean): string {
    return text.replaceAll(HTTP_URL, (candidate) => {
        let end = candidate.length;
        while (end > 0 && TRAILING_PUNCTUATION.includes(candidate[end - 1])) {
            end--;
        }
        if (/^(?:https?|wss?):\/\/$/i.test(candidate)) {
            return candidate;
        }
        const parts = URL_PARTS.exec(candidate.slice(0, end));
        if (!parts) {
            return MALFORMED_URL;
        }
        const [, scheme, authority, path] = parts;
        if (authority === HIDDEN) {
            return scheme + HIDDEN;
        }
        const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
        if (!HOST_AND_PORT.test(hostAndPort)) {
            return MALFORMED_URL;
        }
        const marker = authority === `${HIDDEN}@${hostAndPort}` ? `${HIDDEN}@` : "";
        return scheme + marker + hostAndPort + (keepPath ? path : "") + candidate.slice(end);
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

/** Every address in a word loses what is before the last "@" of the word, because a login can have any character in it. */
const withoutLogins = (text: string) =>
    text.replaceAll(/\S+/g, (word) => {
        const start = word.indexOf("://") + 3;
        const end = word.lastIndexOf("@");
        if (start === 2 || end < start) {
            return word;
        }
        const login = word.slice(start, end);
        // In a web address, what is before the "@" can be a login or a query, so nothing of it can stay.
        if (/[?#]/.test(login) && WEB_SCHEME.test(word.slice(0, end))) {
            return word.slice(0, start) + HIDDEN;
        }
        // The marker shows that the host can be missing too.
        const isMarked = login === HIDDEN || /[/?#]/.test(login);
        return word.slice(0, start) + (isMarked ? `${HIDDEN}@` : "") + word.slice(end + 1);
    });

/** A text for the log: no address in it has a login, and no HTTP or WebSocket address has a query or a fragment. */
export const redactAddresses = (text: string): string => redactHttpUrls(withoutLogins(text), true);
