import { expect, spyOn, test } from "bun:test";
import { NotificationProviderRegistry, sendNotification } from "@/server/notification-provider-registry";

const registry = new NotificationProviderRegistry({ get: () => Promise.resolve(null) });

test("a delivery is repeated after status 429 only", async () => {
    const statuses = [429, 429, 500];
    let requests = 0;
    using server = Bun.serve({
        port: 0,
        fetch: () => Response.json({ error: { message: "Quota exceeded" } }, { status: statuses[requests++] ?? 200 }),
    });
    const { setTimeout: wait } = globalThis;
    const delays: Array<number> = [];
    // The provider waits one to three minutes; the timeout of a request is longer.
    using _timer = spyOn(globalThis, "setTimeout").mockImplementation(
        new Proxy(wait, {
            apply(_target, _self, [callback, delay = 0]: [() => void, number?]) {
                const isRetry = delay >= 60_000 && delay <= 180_000;
                if (isRetry) {
                    delays.push(delay);
                }
                return wait(callback, isRetry ? 0 : delay);
            },
        })
    );
    const notification = {
        type: "GoogleChat",
        googleChatWebhookURL: `http://127.0.0.1:${server.port}/`,
        googleChatMaxRetries: 5,
    };

    const failure: unknown = await sendNotification(registry, notification, "text").catch((error: unknown) => error);

    expect(String(failure)).toContain("HTTP 500");
    expect(String(failure)).toContain("Quota exceeded");
    expect(requests).toBe(3);
    expect(delays).toHaveLength(2);
});
