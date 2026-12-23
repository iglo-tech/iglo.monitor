import { expect, spyOn, test } from "bun:test";
import { NotificationProviderRegistry, sendNotification } from "@/server/notification-provider-registry";

const registry = new NotificationProviderRegistry({ get: () => Promise.resolve(null) });
const notification = {
    type: "smsir",
    smsirApiKey: "key",
    smsirNumber: "09123456789,9987654321",
    smsirTemplate: "42",
};

/** Sends a message to both numbers. A local server answers in place of SMS.ir. */
async function deliver(answer: (mobile: string) => Response) {
    const requests: Array<{ method: string; url: string; key: string | null; type: string | null; body: unknown }> = [];
    const progress = { answered: 0 };
    using server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
            const body: { mobile: string } = await request.json();
            requests.push({
                method: request.method,
                url: request.headers.get("x-original-url") ?? "",
                key: request.headers.get("x-api-key"),
                type: request.headers.get("content-type"),
                body,
            });
            await Bun.sleep(50);
            progress.answered++;
            return answer(body.mobile);
        },
    });
    const { fetch: send } = globalThis;
    using _fetch = spyOn(globalThis, "fetch").mockImplementation(
        Object.assign(
            (input: string | URL | Request, init: RequestInit = {}) => {
                const headers = new Headers(init.headers);
                headers.set("x-original-url", new Request(input).url);
                return send(server.url, { ...init, headers });
            },
            { preconnect: send.preconnect }
        )
    );
    const result: unknown = await sendNotification(registry, notification, "It works").catch((error: unknown) => error);
    return { result, answeredBeforeResult: progress.answered, requests };
}

const requestFor = (mobile: string) => ({
    method: "POST",
    url: "https://api.sms.ir/v1/send/verify",
    key: "key",
    type: "application/json",
    body: { mobile, templateId: 42, parameters: [{ name: "uptkumaalert", value: "It works" }] },
});

test("reports success after SMS.ir has accepted the message for every number", async () => {
    const { result, answeredBeforeResult, requests } = await deliver(() => Response.json({ status: 1 }));

    expect(result).toBe("Sent Successfully.");
    expect(answeredBeforeResult).toBe(2);
    expect(requests).toHaveLength(2);
    expect(requests).toEqual(expect.arrayContaining([requestFor("9123456789"), requestFor("9987654321")]));
});

test.each([400, 401, 500])("reports status %d as an error", async (status) => {
    const { result } = await deliver(() => Response.json({ status: 0 }, { status }));

    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toContain(String(status));
});

test("reports an error when one of the numbers is refused", async () => {
    const { result } = await deliver((mobile) => Response.json({}, { status: mobile === "9987654321" ? 400 : 200 }));

    expect(result).toBeInstanceOf(Error);
});
