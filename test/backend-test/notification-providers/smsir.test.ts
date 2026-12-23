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
async function deliver(answer: (mobile: string) => Response | Promise<Response>) {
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
            const response = await answer(body.mobile);
            progress.answered++;
            return response;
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
    const { result, answeredBeforeResult, requests } = await deliver(async () => {
        await Bun.sleep(50);
        return Response.json({ status: 1 });
    });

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

test("reports a quick refusal of one number after the slow success of the other", async () => {
    const { result, answeredBeforeResult } = await deliver(async (mobile) => {
        if (mobile === "9123456789") {
            return Response.json({}, { status: 400 });
        }
        await Bun.sleep(100);
        return Response.json({ status: 1 });
    });

    expect(result).toBeInstanceOf(Error);
    expect(String(result)).toContain("400");
    expect(answeredBeforeResult).toBe(2);
});
