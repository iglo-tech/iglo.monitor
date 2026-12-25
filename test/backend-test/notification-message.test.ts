import { describe, test, expect } from "bun:test";
import { addressOf, renderText } from "@/server/notifications/message";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";

describe("a template of the owner", () => {
    const monitor = {
        id: 7,
        type: "http",
        name: "Web <shop>",
        url: "https://shop.test/?a=1",
        tags: [{ name: "prod" }, { name: "eu" }],
    };
    const heartbeat = { status: 0 as const, time: "2026-02-03 04:05:06.007", duration: 125 };
    const render = async (
        template: string,
        details: { monitor: MonitorDetails | null; heartbeat: HeartbeatDetails | null } = { monitor, heartbeat }
    ) => renderText(template, { text: "Timed out\nafter 5 s", ...details });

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
        expect(await render("{{ status }} {{ name }} {{ hostnameOrURL }}", { monitor: null, heartbeat: null })).toBe(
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

describe("the address of a monitor", () => {
    const monitor = { id: 7, name: "Shop", url: "https://shop.test/", hostname: "host.test", port: 8080 };

    test.each([
        [null, ""],
        [{ ...monitor, type: "push" }, "Heartbeat"],
        [{ ...monitor, type: "ping" }, "host.test"],
        [{ ...monitor, type: "dns" }, "host.test"],
        [{ ...monitor, type: "port" }, "host.test:8080"],
        [{ ...monitor, type: "gamedig" }, "host.test:8080"],
        [{ ...monitor, type: "steam" }, "host.test:8080"],
        [{ ...monitor, type: "port", port: null }, "host.test"],
        [{ ...monitor, type: "globalping", subtype: "ping" }, "host.test"],
        [{ ...monitor, type: "globalping", subtype: "dns" }, "host.test"],
        [{ ...monitor, type: "globalping", subtype: "http" }, "https://shop.test/"],
        [{ ...monitor, type: "globalping" }, ""],
        [{ ...monitor, type: "http" }, "https://shop.test/"],
        [{ ...monitor, type: "docker", url: "https://" }, ""],
        [{ ...monitor, type: "docker", url: "http://" }, ""],
        [{ ...monitor, type: "docker", url: "" }, ""],
        [{ ...monitor, type: "docker", url: null }, null],
    ])("of %j is %j", (monitorJSON, address) => {
        expect(addressOf(monitorJSON)).toBe(address);
    });
});
