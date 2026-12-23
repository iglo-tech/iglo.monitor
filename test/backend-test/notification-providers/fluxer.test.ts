import { afterAll, afterEach, expect, test } from "bun:test";
import { DOWN, UP } from "@/constants";
import { NotificationProviderRegistry, sendNotification } from "@/server/notification-provider-registry";

const registry = new NotificationProviderRegistry({ get: () => Promise.resolve(null) });
const { TZ: originalZone } = process.env;
const alerts: Array<unknown> = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
        if (request.method === "POST") {
            alerts.push(await request.json());
        }
        return Response.json({ avatar: "image" });
    },
});

afterEach(() => {
    alerts.length = 0;
    if (originalZone === undefined) {
        delete process.env.TZ;
    } else {
        process.env.TZ = originalZone;
    }
});
afterAll(() => server.stop(true));

const monitor = { id: 1, name: "Shop", type: "http", url: "https://shop.test/" };
const wentOffline = Date.UTC(2026, 1, 3, 4, 5, 6) / 1000;

test.each(["Pacific/Kiritimati", "Pacific/Pago_Pago", "UTC"])("the times are right on a server in %s", async (zone) => {
    process.env.TZ = zone;
    expect(new Date(2026, 1, 3).getTimezoneOffset()).toBe({ UTC: 0, "Pacific/Pago_Pago": 660 }[zone] ?? -840);
    const notification = { type: "fluxer", fluxerWebhookUrl: server.url.href };
    const beat = { msg: "text", timezone: zone, localDateTime: "local time", ping: null };

    await sendNotification(registry, notification, "text", monitor, {
        ...beat,
        status: DOWN,
        time: "2026-02-03 04:05:06.007",
    });
    await sendNotification(registry, notification, "text", monitor, {
        ...beat,
        status: UP,
        time: "2026-02-03 05:15:06.007",
        lastDownTime: "2026-02-03 04:05:06.007",
    });

    const service = [
        { name: "Service Name", value: "Shop" },
        { name: "Service URL", value: "https://shop.test/" },
        { name: "Went Offline", value: `<t:${wentOffline}:F>` },
    ];
    const localTime = { name: `Time (${zone})`, value: "local time" };
    expect(alerts).toEqual([
        {
            username: "iglo.monitor",
            embeds: [
                {
                    title: "❌ Your service Shop went down. ❌",
                    color: 0xff_00_00,
                    fields: [...service, localTime, { name: "Error", value: "text" }],
                },
            ],
        },
        {
            username: "iglo.monitor",
            embeds: [
                {
                    title: "✅ Your service Shop is up! ✅",
                    color: 0x00_ff_00,
                    fields: [...service, { name: "Downtime Duration", value: "1h 10m" }, localTime],
                },
            ],
        },
    ]);
});
