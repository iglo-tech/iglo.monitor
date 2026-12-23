const HTTP_URL = /https?:\/\/[^\s"<>]+/gi;
const URL_PARTS = /^(https?:\/\/)([^/?#\\]+)([^?#]*)/i;
const TRAILING_PUNCTUATION = "),.;!'`\\";

function redactHttpUrls(text: string, keepPath: boolean): string {
    return text.replaceAll(HTTP_URL, (candidate) => {
        let end = candidate.length;
        while (end > 0 && TRAILING_PUNCTUATION.includes(candidate[end - 1])) {
            end--;
        }
        const parts = URL_PARTS.exec(candidate.slice(0, end));
        if (!parts) {
            return candidate;
        }
        const [, scheme, authority, path] = parts;
        const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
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
function redactValue(value: unknown, keepPath: boolean, seen: Map<Error, Error>): unknown {
    if (typeof value === "string") {
        return redactHttpUrls(value, keepPath);
    }
    if (value instanceof Error) {
        return redactError(value, keepPath, seen);
    }
    return Array.isArray(value) ? value.map((item) => redactValue(item, keepPath, seen)) : value;
}

function redactError(error: Error, keepPath: boolean, seen: Map<Error, Error>): Error {
    const known = seen.get(error);
    if (known) {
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

/** Removes userinfo, query and fragment from HTTP URLs in an error, and the path unless it is kept. */
export function redactHttpErrorUrls(error: Error, keepPath: boolean): Error {
    return redactError(error, keepPath, new Map());
}
