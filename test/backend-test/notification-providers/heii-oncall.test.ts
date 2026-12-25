import { afterEach, expect, spyOn, test } from "bun:test";
import { UP } from "@/constants";
import { sendNotification } from "@/server/notification-provider-registry";
import { testRegistry } from "@/../test/notification-registry";
import type { HeartbeatDetails } from "@/server/notifications/message";

const registry = testRegistry({ primaryBaseURL: "https://monitor.test" });
const bodies: Array<unknown> = [];
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The client always calls `fetch` with these arguments.
const fetchMock = spyOn(globalThis, "fetch").mockImplementation(((_url: URL, { body }: RequestInit) => {
    bodies.push(JSON.parse(String(body)));
    return Promise.resolve(new Response("ok"));
}) as typeof fetch);
afterEach(() => fetchMock.mockRestore());

test("the address of the monitor stays out of the heartbeat of the next notification", async () => {
    const heartbeat: HeartbeatDetails = { status: UP, msg: "fixed" };

    await sendNotification(registry, { type: "HeiiOnCall" }, "fixed", { id: 7, name: "Contract" }, heartbeat);

    expect(bodies).toEqual([{ status: UP, msg: "fixed", url: "https://monitor.test/dashboard/7" }]);
    expect(heartbeat).toEqual({ status: UP, msg: "fixed" });
});
