import { afterAll, beforeEach, expect, test } from "bun:test";
import { DOWN } from "@/constants";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";
import type { AlertStatus } from "@/server/status-change";

const registry = testRegistry();
const requests: Array<{ path: string; body: string }> = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
        requests.push({ path: new URL(request.url).pathname, body: await request.text() });
        return new Response(null, { status: 204 });
    },
});
const { origin } = server.url;
const monitor = { id: 1, name: "Contract", type: "http", url: "https://shop.test" };

beforeEach(() => {
    requests.length = 0;
});
afterAll(() => server.stop(true));

test("Keep removes only one slash at the end of the address", async () => {
    await sendNotification(registry, { type: "Keep", webhookURL: `${origin}/keep//` }, "It works");

    expect(requests.map(({ path }) => path)).toEqual(["/keep//alerts/event/uptimekuma"]);
});

test.each([undefined, ""])("Grafana OnCall sends nothing with the address %p", async (GrafanaOncallURL) => {
    const notification = { type: "GrafanaOncall", GrafanaOncallURL };
    const error = await sendNotification(registry, notification, "It works").catch((error_: unknown) => error_);

    expect(String(error)).toContain("GrafanaOncallURL cannot be empty");
    expect(requests).toEqual([]);
});

test("SIGNL4 keeps the order of the keys", async () => {
    await sendNotification(registry, { type: "SIGNL4", webhookURL: origin }, "down", monitor, { status: DOWN });

    expect(Object.keys(Object(JSON.parse(requests[0].body)))).toEqual([
        "heartbeat",
        "monitor",
        "msg",
        "X-S4-SourceSystem",
        "monitorUrl",
        "title",
        "X-S4-ExternalID",
        "X-S4-Status",
    ]);
});

test("squadcast leaves out a colour of null, and a tag wins over the address", async () => {
    const tags = [
        { name: "team", value: "a", color: null },
        { name: "AlertAddress", value: "desk", color: "#fff" },
    ];
    await sendNotification(
        registry,
        { type: "squadcast", squadcastWebhookURL: origin },
        "down",
        { ...monitor, tags },
        { status: DOWN }
    );

    expect(JSON.parse(requests[0].body)).toHaveProperty("tags", {
        AlertAddress: { value: "desk", color: "#fff" },
        team: { value: "a" },
    });
});

test("Home Assistant accepts an address with spaces around it", async () => {
    await sendNotification(
        registry,
        { type: "HomeAssistant", homeAssistantUrl: `  ${origin}/ha/  `, longLivedAccessToken: "token" },
        "It works"
    );

    expect(requests.map(({ path }) => path)).toEqual(["/ha/api/services/notify/notify"]);
});

test("Google Sheets gets the status code, and no response time for a ping of 0", async () => {
    // Not in the type of a heartbeat, but the provider reads it.
    const heartbeat = { status: DOWN as AlertStatus, ping: 0, statusCode: 503 };
    const notification = { type: "GoogleSheets", googleSheetsWebhookUrl: origin };
    await sendNotification(registry, notification, "down", monitor, heartbeat);

    expect(JSON.parse(requests[0].body)).toMatchObject({ statusCode: 503, responseTime: "N/A" });
});
