// @ts-nocheck

import { describe, test, expect } from "bun:test";
import NotificationProvider from "@/server/notification-providers/notification-provider";

describe("NotificationProvider.throwGeneralAxiosError()", () => {
    const provider = new NotificationProvider();

    test("expands AggregateError causes", () => {
        let err1 = new Error("connect ECONNREFUSED 127.0.0.1:443");
        err1.code = "ECONNREFUSED";
        let err2 = new Error("connect ECONNREFUSED ::1:443");
        err2.code = "ECONNREFUSED";

        let aggErr = new AggregateError([err1, err2], "AggregateError");

        expect(() => provider.throwGeneralAxiosError(aggErr)).toThrow(/^AggregateError - caused by: .+/);
    });

    test("expands AggregateError wrapped in error.cause", () => {
        let innerErr = new Error("connect ETIMEDOUT 10.0.0.1:443");
        innerErr.code = "ETIMEDOUT";

        let aggErr = new AggregateError([innerErr], "AggregateError");
        let outerErr = new Error("Request failed");
        outerErr.cause = aggErr;

        expect(() => provider.throwGeneralAxiosError(outerErr)).toThrow(/^Request failed - caused by: .+/);
    });
});

describe("NotificationProvider.renderTemplate()", () => {
    const provider = new NotificationProvider();
    const monitor = {
        type: "http",
        name: "Web <shop>",
        url: "https://shop.test/?a=1",
        tags: [{ name: "prod" }, { name: "eu" }],
    };
    const heartbeat = { status: 0, time: "2026-02-03 04:05:06.007", duration: 125 };
    const render = (template, monitorJSON = monitor, heartbeatJSON = heartbeat) =>
        provider.renderTemplate(template, "Timed out\nafter 5 s", monitorJSON, heartbeatJSON);

    test.each([
        ["{{ status }} {{ name }}: {{ hostnameOrURL }}", "🔴 Down Web <shop>: https://shop.test/?a=1"],
        ["{{ STATUS }} {{ NAME }}: {{ HOSTNAME_OR_URL }}", "🔴 Down Web <shop>: https://shop.test/?a=1"],
        ['{"text": {{ msg | json }}}', String.raw`{"text": "Timed out\nafter 5 s"}`],
        ["{{ name | escape }}{{ msg | newline_to_br | strip_newlines }}", "Web &lt;shop&gt;Timed out<br />after 5 s"],
        ["{{ monitorJSON.tags | map: 'name' | join: ', ' }}", "prod, eu"],
        ["{% for tag in monitorJSON.tags %}[{{ tag.name }}]{% endfor %}", "[prod][eu]"],
        ["{% if heartbeatJSON.status == 0 %}down{% else %}up{% endif %}", "down"],
        ["{{ heartbeatJSON.time | date: '%d.%m.%Y %H:%M' }}", "03.02.2026 04:05"],
        ["{{ heartbeatJSON.duration | divided_by: 60 | round }} min", "2 min"],
        ["{{ missing }}{{ monitorJSON.missing.field | default: 'none' }}", "none"],
    ])("renders %p", async (template, expected) => {
        expect(await render(template)).toBe(expected);
    });

    test("uses placeholders for a test notification", async () => {
        expect(await render("{{ status }} {{ name }} {{ hostnameOrURL }}", null, null)).toBe(
            "⚠️ Test Monitor Name not available testing.hostname"
        );
    });

    test.each([
        ["{% if %}x", "invalid value expression"],
        ["{{ name | nope }}", null],
        ["{% nope %}", 'tag "nope" not found'],
        ["{% include 'file' %}", "ENOENT"],
    ])("handles the invalid template %p", async (template, message) => {
        if (message === null) {
            expect(await render(template)).toBe("Web <shop>");
        } else {
            expect(await render(template).then(String, String)).toContain(message);
        }
    });
});
