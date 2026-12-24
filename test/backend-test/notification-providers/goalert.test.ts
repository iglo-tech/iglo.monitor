import { afterAll, beforeEach, expect, test } from "bun:test";
import { DOWN, UP } from "@/constants";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";

const registry = testRegistry();
const requests: Array<{ method: string; path: string; type: string | null; form: Record<string, string> }> = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
        const { pathname, search } = new URL(request.url);
        requests.push({
            method: request.method,
            path: pathname + search,
            type: request.headers.get("content-type"),
            form: Object.fromEntries(new URLSearchParams(await request.text())),
        });
        return new Response(null, { status: 204 });
    },
});
const notification = { type: "GoAlert", goAlertBaseURL: server.url.origin, goAlertToken: "token" };
const requestWith = (form: Record<string, string>) => ({
    method: "POST",
    path: "/api/v2/generic/incoming?token=token",
    type: "application/x-www-form-urlencoded;charset=UTF-8",
    form,
});

beforeEach(() => {
    requests.length = 0;
});
afterAll(() => server.stop(true));

test("a recovery closes the alert of the same monitor, whatever the messages say", async () => {
    for (const id of [1, 2]) {
        await sendNotification(registry, notification, "timeout", { id, name: "Contract" }, { status: DOWN });
        await sendNotification(registry, notification, "refused", { id, name: "Contract" }, { status: DOWN });
        await sendNotification(registry, notification, "200 - OK", { id, name: "Contract" }, { status: UP });
    }

    expect(requests).toEqual(
        ["iglo.monitor-1", "iglo.monitor-2"].flatMap((dedup) => [
            requestWith({ summary: "timeout", dedup }),
            requestWith({ summary: "refused", dedup }),
            requestWith({ summary: "200 - OK", dedup, action: "close" }),
        ])
    );
});

test("a message without a monitor has no key", async () => {
    await sendNotification(registry, notification, "It works");

    expect(requests).toEqual([requestWith({ summary: "It works" })]);
});
