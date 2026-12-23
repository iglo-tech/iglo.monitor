/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { expect, spyOn, test } from "bun:test";
import httpClient, { request } from "@/server/http-client";
import { redactHttpErrorUrls } from "@/server/http-error-url";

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

test("redaction time grows linearly with hostile input", () => {
    const patterns = [
        (size: number) => `http://h/?${"!".repeat(size)}x`,
        (size: number) => `http://h/${")".repeat(size)}x`,
        (size: number) => "http://".repeat(size / 7),
        (size: number) => `http://${"@".repeat(size)}`,
        (size: number) => "http://h/?a ".repeat(size / 12),
        (size: number) => "h".repeat(size),
    ];
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- Only this test uses it.
    const fastest = (text: string) =>
        Math.min(
            ...Array.from({ length: 5 }, () => {
                const start = performance.now();
                redactHttpErrorUrls(new Error(text), true);
                return performance.now() - start;
            })
        );
    for (const pattern of patterns) {
        const small = fastest(pattern(20_000));
        const large = fastest(pattern(160_000));
        // 8 times the input takes about 8 times as long when linear and 64 times when quadratic.
        expect(large).toBeLessThan(Math.max(small, 0.5) * 32);
    }
});
