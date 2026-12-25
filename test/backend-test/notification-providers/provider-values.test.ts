import { afterAll, beforeEach, expect, test } from "bun:test";
import { DOWN, UP } from "@/constants";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";
import type { AlertStatus } from "@/server/status-change";

const registry = testRegistry();
const requests: Array<{ method: string; url: URL; body: string }> = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
        requests.push({ method: request.method, url: new URL(request.url), body: await request.text() });
        return Response.json({ errmsg: "ok" });
    },
});
const url = new URL("/hook", server.url).href;

beforeEach(() => {
    requests.length = 0;
});
afterAll(() => server.stop(true));

const shop = { id: 1, name: "My shop", type: "http", url: "https://shop.test/" };
const blog = { id: 2, name: "Blog", type: "http", url: "https://blog.test/" };
const beat = (status: AlertStatus) => ({ status, msg: "text", timezone: "UTC", localDateTime: "2026-02-03 04:05:06" });

/** Sends one message and returns its request. Without a status it is a test message. */
async function requestOf(notification: { type: string }, monitor = shop, status?: AlertStatus) {
    const heartbeat = status === undefined ? null : beat(status);
    await sendNotification(registry, notification, "text", heartbeat && monitor, heartbeat);
    expect(requests).toHaveLength(1);
    return requests.splice(0)[0];
}

/** Sends one message and compares the body of its request. */
async function expectBody<T>(body: T, ...values: Parameters<typeof requestOf>) {
    expect(JSON.parse((await requestOf(...values)).body)).toEqual(body);
}

const signl4Body = (monitor: typeof shop, status: AlertStatus, title: string, state: string) => ({
    heartbeat: beat(status),
    monitor,
    msg: "text",
    monitorUrl: monitor.url,
    title,
    "X-S4-SourceSystem": "iglo.monitor",
    "X-S4-ExternalID": `iglo.monitor-${monitor.id}`,
    "X-S4-Status": state,
});

const alertNowDown = (name: string, id: number) => ({
    summary: `[${name}] 🔴 Application went down - text`,
    status: "open",
    event_type: "ERROR",
    event_id: `iglo.monitor-${id}`,
});

test("AlertNow closes the incident that the down alert of the same monitor opened", async () => {
    const notification = { type: "AlertNow", alertNowWebhookURL: url };
    await expectBody(alertNowDown("My shop", 1), notification, shop, DOWN);
    await expectBody(alertNowDown("Blog", 2), notification, blog, DOWN);
    await expectBody(
        {
            summary: "[My shop] ✅ Application is back online - text",
            status: "close",
            event_type: "INFO",
            event_id: "iglo.monitor-1",
        },
        notification,
        shop,
        UP
    );
});

test("SIGNL4 resolves the alert of the same monitor only", async () => {
    const notification = { type: "SIGNL4", webhookURL: url };
    for (const monitor of [shop, blog]) {
        await expectBody(signl4Body(monitor, DOWN, "iglo.monitor Monitor 🔴 Down", "new"), notification, monitor, DOWN);
        await expectBody(signl4Body(monitor, UP, "iglo.monitor Monitor ✅ Up", "resolved"), notification, monitor, UP);
    }
});

test.each([
    ["specify-mobiles", "\n@100 @200", { isAtAll: false, atMobiles: ["100", "200"], atUserIds: [] }],
    ["specify-users", "\n@anna @jan", { isAtAll: false, atMobiles: [], atUserIds: ["anna", "jan"] }],
    ["everyone", "", { isAtAll: true, atMobiles: [], atUserIds: [] }],
    ["nobody", "", { isAtAll: false, atMobiles: [], atUserIds: [] }],
])("DingDing with the setting %s", async (mentioning, mentions, at) => {
    const notification = {
        type: "DingDing",
        webHookUrl: `${url}?access_token=token`,
        secretKey: "secret",
        mentioning,
        mobileList: ["100", "200"],
        userList: ["anna", "jan"],
    };

    await expectBody({ msgtype: "text", text: { content: `text${mentions}` }, at }, notification);
    await expectBody(
        {
            msgtype: "markdown",
            markdown: {
                title: "[DOWN] My shop",
                text: `## [DOWN] My shop \n> text\n> Time (UTC): 2026-02-03 04:05:06${mentions}`,
            },
            at,
        },
        notification,
        shop,
        DOWN
    );
});

test.each<[string, AlertStatus | undefined, string]>([
    ["a down alert", DOWN, "#b73419"],
    ["an up alert", UP, "#67b518"],
    ["a test message", undefined, "#67b518"],
])("Bitrix24 has the right colour for %s", async (_name, status, colour) => {
    const notification = { type: "Bitrix24", bitrix24WebhookURL: url, bitrix24UserID: "7" };
    const request = await requestOf(notification, shop, status);

    expect(request.method).toBe("GET");
    expect(request.url.pathname).toBe("/hook/im.notify.system.add.json");
    expect(Object.fromEntries(request.url.searchParams)).toEqual({
        user_id: "7",
        message: "[B]iglo.monitor[/B]",
        "ATTACH[COLOR]": colour,
        "ATTACH[BLOCKS][0][MESSAGE]": "text",
    });
});
