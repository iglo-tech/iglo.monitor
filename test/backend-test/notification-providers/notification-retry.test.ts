import { expect, spyOn, test } from "bun:test";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";

const registry = testRegistry();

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

test.each([-1, 0.5, "text", {}, 0, null])(
    "a message is sent once with %p tries, and a refusal is an error",
    async (tries) => {
        let requests = 0;
        using server = Bun.serve({
            port: 0,
            fetch: () => {
                requests++;
                return new Response("", { status: 429 });
            },
        });
        const notification = {
            type: "GoogleChat",
            googleChatWebhookURL: `http://127.0.0.1:${server.port}/`,
            googleChatMaxRetries: tries,
        };
        const failure: unknown = await sendNotification(registry, notification, "text").catch(
            (error: unknown) => error
        );
        expect(String(failure)).toContain("HTTP 429");
        expect(requests).toBe(1);
    }
);
