import { afterAll, beforeEach, expect, test } from "bun:test";
import { DOWN } from "@/constants";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";
import type { HeartbeatDetails } from "@/server/notifications/message";

const registry = testRegistry();
const requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }> = [];
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
        requests.push({
            method: request.method,
            path: new URL(request.url).pathname,
            headers: Object.fromEntries(request.headers),
            body: await request.text(),
        });
        return new Response("OK");
    },
});
const monitor = { id: 1, name: "Żółw" };
const heartbeat: HeartbeatDetails = { status: DOWN, msg: "timeout" };
const body =
    '{"heartbeat":{"status":0,"msg":"timeout"},"monitor":{"id":1,"name":"Żółw"},"msg":"[Żółw] [🔴 Down] timeout"}';

beforeEach(() => {
    requests.length = 0;
});
afterAll(() => server.stop(true));

test.each([
    ["no headers", undefined, "application/json"],
    ["another header", { "X-Own": "yes" }, "application/json"],
    ["the JSON content type", { "Content-Type": "application/json" }, "application/json"],
    ["another content type", { "Content-Type": "application/vnd.api+json" }, "application/vnd.api+json"],
    ["a content type in lower case", { "content-type": "text/plain" }, "text/plain"],
    ["an empty content type", { "Content-Type": "" }, "application/json"],
    ["a content type of spaces", { "Content-Type": "   " }, "application/json"],
])("a JSON webhook with %s sends the JSON", async (_name, headers, contentType) => {
    await sendNotification(
        registry,
        {
            type: "webhook",
            webhookURL: new URL("/hook", server.url).href,
            webhookContentType: "json",
            webhookAdditionalHeaders: headers && JSON.stringify(headers),
        },
        "[Żółw] [🔴 Down] timeout",
        monitor,
        heartbeat
    );

    expect(requests).toEqual([
        {
            method: "POST",
            path: "/hook",
            headers: {
                accept: "*/*",
                "accept-encoding": "gzip, deflate, br, zstd",
                connection: "keep-alive",
                "content-length": String(Buffer.byteLength(body)),
                "content-type": contentType,
                host: server.url.host,
                "user-agent": expect.any(String),
                ...(headers && "X-Own" in headers && { "x-own": "yes" }),
            },
            body,
        },
    ]);
});
