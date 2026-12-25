import { expect, spyOn, test } from "bun:test";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";

const registry = testRegistry();

/** The provider waits one to three minutes between two tries. The timeout of a request is longer. */
function skipWaits(delays: Array<number> = []) {
    const { setTimeout: wait } = globalThis;
    return spyOn(globalThis, "setTimeout").mockImplementation(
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
}

test("a delivery is repeated after status 429 only", async () => {
    const statuses = [429, 429, 500];
    let requests = 0;
    using server = Bun.serve({
        port: 0,
        fetch: () => Response.json({ error: { message: "Quota exceeded" } }, { status: statuses[requests++] ?? 200 }),
    });
    const delays: Array<number> = [];
    using _timer = skipWaits(delays);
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

test.each([
    [-1, 1],
    [0.5, 1],
    ["text", 1],
    [{}, 1],
    [0, 1],
    [null, 1],
    [1.1, 2],
    [11, 10],
])(
    "with %p as the number of tries, a message that is always refused is sent %i times and fails",
    async (tries, sent) => {
        let requests = 0;
        using server = Bun.serve({
            port: 0,
            fetch: () => {
                requests++;
                return new Response("", { status: 429 });
            },
        });
        using _timer = skipWaits();
        const notification = {
            type: "GoogleChat",
            googleChatWebhookURL: `http://127.0.0.1:${server.port}/`,
            googleChatMaxRetries: tries,
        };
        const failure: unknown = await sendNotification(registry, notification, "text").catch(
            (error: unknown) => error
        );
        expect(String(failure)).toContain("HTTP 429");
        expect(requests).toBe(sent);
    }
);
