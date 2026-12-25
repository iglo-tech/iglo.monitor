import { afterAll, beforeEach, expect, test } from "bun:test";
import { DOWN } from "@/constants";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";
import type { HeartbeatDetails } from "@/server/notifications/message";

const registry = testRegistry();
let requests: Array<{ method: string; path: string; query: Array<[string, string]> }> = [];
let failure: Response | undefined;
const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ method, url }) => {
        const { pathname, searchParams } = new URL(url);
        requests.push({ method, path: pathname, query: [...searchParams] });
        if (method === "GET") {
            return Response.json({ avatar: null });
        }
        return failure ?? Response.json({ id: "1" });
    },
});

beforeEach(() => {
    requests = [];
    failure = undefined;
});
afterAll(() => server.stop(true));

const monitor = { id: 1, name: "Shop", type: "http", url: "https://shop.test/" };
const heartbeat: HeartbeatDetails = {
    status: DOWN,
    msg: "broken",
    time: "2026-02-03 04:05:06.007",
    timezone: "UTC",
    localDateTime: "now",
};
const send = (address: string, settings = {}) =>
    sendNotification(
        registry,
        { type: "discord", discordWebhookUrl: new URL(address, server.url).href, ...settings },
        "text",
        monitor,
        heartbeat
    );

const inThread = { discordChannelType: "postToThread", threadId: "42" };

test.each([
    ["no query", "/hook", {}, "/hook", []],
    ["a slash at the end", "/hook/", {}, "/hook/", []],
    ["the path of a compatible service", "/api/webhooks/1/token/slack", {}, "/api/webhooks/1/token/slack", []],
    ["the thread of the setting", "/hook", inThread, "/hook", [["thread_id", "42"]]],
    ["a thread in the address", "/hook?thread_id=7", {}, "/hook", [["thread_id", "7"]]],
    ["wait=true in the address", "/hook?wait=true&thread_id=7", {}, "/hook", [["thread_id", "7"]]],
    ["wait=false in the address", "/hook?thread_id=7&wait=false", {}, "/hook", [["thread_id", "7"]]],
    ["wait twice in the address", "/hook?wait=false&wait=0", inThread, "/hook", [["thread_id", "42"]]],
    [
        "other parameters with special characters",
        "/hook?key=a%20b%26c&key=%2B&empty=&wait=false",
        inThread,
        "/hook",
        [
            ["key", "a b&c"],
            ["key", "+"],
            ["empty", ""],
            ["thread_id", "42"],
        ],
    ],
])("a message asks Discord once to confirm it, with %s", async (_, address, settings, path, others) => {
    await send(address, settings);

    const query = requests.at(-1)?.query ?? [];
    expect(requests.at(-1)).toMatchObject({ method: "POST", path });
    expect(query.filter(([name]) => name === "wait")).toEqual([["wait", "true"]]);
    expect(query.filter(([name]) => name !== "wait")).toEqual(others.map(([name, value]) => [name, value]));
});

test("a message that Discord did not save does not count as delivered", async () => {
    failure = Response.json({ message: "Unknown Channel", code: 10_003 }, { status: 404 });
    const outcome = await send("/hook").then(
        () => "delivered",
        () => "failed"
    );
    expect(outcome).toBe("failed");
    expect(requests.map(({ method }) => method)).toEqual(["GET", "POST"]);
});
