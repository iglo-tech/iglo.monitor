import { expect, spyOn, test } from "bun:test";
import { request } from "@/server/http-client";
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

test.each([
    ["https://api.telegram.org/bot123:fixture/sendMessage", "https://api.telegram.org/bot[redacted]/sendMessage"],
    [
        "https://bot.example.test/bridge/bot123%3Afixture/sendMessage",
        "https://bot.example.test/bridge/bot[redacted]/sendMessage",
    ],
    [
        "https://discord.com/api/v10/webhooks/123/fixture/slack",
        "https://discord.com/api/v10/webhooks/123/[redacted]/slack",
    ],
    ["https://hooks.slack.com/services/T123/B123/fixture", "https://hooks.slack.com/services/[redacted]"],
    [
        "https://chat.example.test/ocs/v2.php/apps/spreed/api/v1/bot/fixture/message",
        "https://chat.example.test/ocs/v2.php/apps/spreed/api/v1/bot/[redacted]/message",
    ],
])("redacts a known credential path in %s", (source, expected) => {
    const error = new Error(`Could not reach <${source}?key=fixture>`);
    expect(redactHttpErrorUrls(error).message).toBe(`Could not reach <${expected}>`);
});

test("keeps messages without HTTP URLs unchanged", () => {
    const error = new Error("Resolution failed [::1]:80 (code=ConnectionRefused)");
    expect(redactHttpErrorUrls(error).message).toBe("Resolution failed [::1]:80 (code=ConnectionRefused)");
});
