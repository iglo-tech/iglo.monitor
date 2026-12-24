/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { expect, spyOn, test } from "bun:test";
import httpClient, { request } from "@/server/http-client";
import { redactAddresses, redactHttpErrorUrls } from "@/server/http-error-url";

test("keeps the transport code and redacts URLs in the message, stack and path", async () => {
    const url = "https://fixture-user:fixture-password@example.test:443/status?token=fixture-query";
    const original = Object.assign(new Error(`Request failed (${url})`), {
        code: "Malformed_HTTP_Response",
        path: url,
    });
    const fetch = spyOn(globalThis, "fetch").mockRejectedValueOnce(original);
    try {
        await expect(request({ url })).rejects.toMatchObject({
            message: "Request failed (https://example.test:443/status)",
            code: "Malformed_HTTP_Response",
            path: "https://example.test:443/status",
        });
        expect(original.stack).toContain("https://example.test:443/status");
        expect(original.stack).not.toContain("fixture-query");
        expect(original.stack).not.toContain("fixture-password");
    } finally {
        fetch.mockRestore();
    }
});

const secretUrl =
    "https://fixture-user:fixture-password@example.test:8443/hook/fixture-path?key=fixture-query#fixture-hash";

test("monitor errors keep the path and notification errors keep only the origin", () => {
    const text = `Could not reach <${secretUrl}>, then (${secretUrl}).`;
    expect(redactHttpErrorUrls(new Error(text), true).message).toBe(
        "Could not reach <https://example.test:8443/hook/fixture-path>, then (https://example.test:8443/hook/fixture-path)."
    );
    expect(redactHttpErrorUrls(new Error(text), false).message).toBe(
        "Could not reach <https://example.test:8443>, then (https://example.test:8443)."
    );
});

test.each(["`", "\\", "'", "|"])("removes a query that contains %s", (character) => {
    const error = new Error(`failed https://example.test/a?key=${character}fixture`);
    expect(redactHttpErrorUrls(error, true).message).toBe("failed https://example.test/a");
});

test("notification requests omit the URL path from errors and monitor requests keep it", async () => {
    const url = "https://hooks.example.test/fixture-token?key=fixture";
    const fetch = spyOn(globalThis, "fetch");
    try {
        fetch.mockRejectedValueOnce(new Error(`failed fetching "${url}"`));
        await expect(httpClient.post(url, {})).rejects.toThrow('failed fetching "https://hooks.example.test"');
        fetch.mockRejectedValueOnce(new Error(`failed fetching "${url}"`));
        await expect(request({ url })).rejects.toThrow('failed fetching "https://hooks.example.test/fixture-token"');
    } finally {
        fetch.mockRestore();
    }
});

test("keeps messages without HTTP URLs unchanged", () => {
    const text = "Resolution failed [::1]:80 (code=ConnectionRefused)";
    expect(redactHttpErrorUrls(new Error(text), false).message).toBe(text);
});

test("redacts causes and aggregated errors, including circular ones", () => {
    const cause = new AggregateError([new Error(secretUrl)], secretUrl);
    const error = new Error("outer", { cause });
    cause.cause = error;
    expect(redactHttpErrorUrls(error, false)).toBe(error);
    expect(cause.message).toBe("https://example.test:8443");
    expect(cause.errors[0].message).toBe("https://example.test:8443");
    expect(cause.cause).toBe(error);
});

test("redacts errors whose properties cannot be assigned", () => {
    const frozen = Object.freeze(Object.assign(new TypeError(secretUrl), { code: "FIXTURE" }));
    expect(redactHttpErrorUrls(frozen, false)).toMatchObject({
        name: "TypeError",
        code: "FIXTURE",
        message: "https://example.test:8443",
    });
    const exception = new DOMException(secretUrl, "NetworkError");
    expect(redactHttpErrorUrls(exception, false)).toMatchObject({
        name: "NetworkError",
        message: "https://example.test:8443",
    });
});

test.each([
    "http:///fixture-user:fixture-secret@example.test",
    "http://?key=fixture-secret",
    "http://#fixture-secret",
    "http://fixture-user:fixture-secret/rest@example.test",
    "http://fixture-user:fixture-secret",
    "http://@/fixture-secret",
])("replaces the malformed URL %s", (url) => {
    for (const keepPath of [true, false]) {
        expect(redactHttpErrorUrls(new Error(`failed "${url}"`), keepPath).message).toBe('failed "[malformed URL]"');
    }
});

test.each([
    ["URL must start with http:// or https://", "URL must start with http:// or https://"],
    ["http://[::1]:80/a?b: refused", "http://[::1]:80/a: refused"],
    ["http://example.test:80: refused", "http://example.test:80: refused"],
])("redacts %s to %s", (source, expected) => {
    expect(redactHttpErrorUrls(new Error(source), true).message).toBe(expected);
});

test("redacts an errors array that contains itself", () => {
    const errors: Array<unknown> = [new Error(secretUrl)];
    errors.push(errors);
    const redacted = redactHttpErrorUrls(Object.assign(new Error(secretUrl), { errors }), false);
    expect(redacted.message).toBe("https://example.test:8443");
    expect(errors).toHaveLength(2);
    expect(redacted).toMatchObject({ errors: [{ message: "https://example.test:8443" }, {}] });
});

test("falls back to a copy when an error property throws", () => {
    const unreadable = {
        get: () => {
            throw new Error("fixture accessor");
        },
    };
    const error = Object.defineProperty(Object.assign(new Error(secretUrl), { code: "FIXTURE" }), "cause", unreadable);
    expect(redactHttpErrorUrls(error, false)).toMatchObject({ message: "https://example.test:8443", code: "FIXTURE" });
    const withoutMessage = Object.defineProperty(new Error("fixture"), "message", unreadable);
    expect(redactHttpErrorUrls(withoutMessage, false).message).toBe("HTTP request failed");
});

// Quadratic code needs about a minute for one of these inputs, and linear code a few milliseconds.
test.each([
    ["punctuation in a query", `http://h/?${"!".repeat(200_000)}x`],
    ["punctuation in a path", `http://h/${")".repeat(200_000)}x`],
    ["repeated schemes", "http://".repeat(30_000)],
    ["repeated @", `http://${"@".repeat(200_000)}`],
    ["repeated colons", `http://${":".repeat(200_000)}x`],
    ["repeated brackets", `http://${"[".repeat(200_000)}x`],
    ["many URLs", "http://h/?a ".repeat(17_000)],
])(
    "redacts long hostile input quickly: %s",
    (_name, text) => {
        const error = new Error(text);
        const start = performance.now();
        redactHttpErrorUrls(error, true);
        expect(performance.now() - start).toBeLessThan(5000);
    },
    180_000
);

const redacted: Array<[string, string]> = [
    ["postgres://user:pass@db.test:5432/app?sslmode=disable", "postgres://db.test:5432/app?sslmode=disable"],
    ["redis://:pass@cache.test", "redis://cache.test"],
    ["mongodb+srv://user:pass@one.test,two.test/app", "mongodb+srv://one.test,two.test/app"],
    ["AMQP://token@queue.test,", "AMQP://queue.test,"],
    ["wss://user:pass@socket.test/@room?id=1", "wss://[hidden]@room"],
    ["ws://socket.test:81/room?token=1#part", "ws://socket.test:81/room"],
    ["http://user:12#x@page.test/list", "http://[hidden]"],
    ["https://page.test/a?token=abc@rest and more", "https://[hidden] and more"],
    ["wss://page.test/a#abc@rest", "wss://[hidden]"],
    ["postgres://user:pass@db.test,https://page.test/a?token=abc@rest", "postgres://[hidden]"],
    ["https://user:pass@page.test/@name?key=1#part.", "https://[hidden]@name."],
    ["[postgres://user:p@ss:w@db.test]", "[postgres://db.test]"],
    ["'postgres://user:it's@db.test/app' is not valid", "'postgres://db.test/app' is not valid"],
    ["https://one.test/path,postgres://user:pass@db.test/app", "https://[hidden]@db.test/app"],
    ["postgres://user:a://b@db.test/app", "postgres://[hidden]@db.test/app"],
    ["https://user:1/2@page.test/list", "https://[hidden]@page.test/list"],
    ["https://user:1?2@page.test/list", "https://[hidden]"],
    ['{"a":"redis://u:p@one.test","b":"redis://u:p@two.test"}', '{"a":"redis://[hidden]@two.test"}'],
    ["postgres://user:p/a?s#s@db.test/app", "postgres://[hidden]@db.test/app"],
];
test.each(redacted)("a log entry has %p as %p, and it stays like that", (text, expected) => {
    expect(redactAddresses(`Cannot open ${text}`)).toBe(`Cannot open ${expected}`);
    expect(redactAddresses(`Cannot open ${expected}`)).toBe(`Cannot open ${expected}`);
});

test.each([
    "Listening on:  http://127.0.0.1:3001",
    "Connection to redis://cache.test:6379 failed, ask admin@mail.test",
    "The proxy refused the connection (HTTP 407)",
    "Unexpected answer: [hidden]",
    "It must have the form mongodb://host:port/database, with user:password@ before the host for a login",
    "http://[::1]:8080/path and [malformed URL]",
])("a log entry keeps %p", (text) => {
    expect(redactAddresses(text)).toBe(text);
});

test.each([
    ["letters", "a".repeat(1_000_000)],
    ["letters before an address", `${"a".repeat(1_000_000)}://`],
    ["schemes", "a://".repeat(250_000)],
    ["open quotes", "\"a://'b://`c://".repeat(70_000)],
    ["one open quote", `"a://${"b".repeat(1_000_000)}`],
    ["backslashes", `"a://${"\\".repeat(1_000_001)}`],
    ["@ in an address", `a://${"@".repeat(1_000_000)}`],
    ["many logins", "postgres://u:p@h ".repeat(60_000)],
    ["web addresses", `http://${"@/:[".repeat(250_000)}`],
])("cleans a long hostile log entry quickly: %s", (_name, text) => {
    const start = performance.now();
    redactAddresses(text);
    expect(performance.now() - start).toBeLessThan(5000);
});
