import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { Fields } from "@/../test/integration-test/contracts/harness";
import { testRegistry } from "@/../test/notification-registry";

const requests: Array<Fields> = [];
const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
        requests.push(await request.json());
        return new Response("");
    },
});
const url = String(server.url);
const monitor = { id: 7, name: "Shop", type: "http", url: "https://shop.test" };

beforeEach(() => {
    requests.length = 0;
});
afterAll(() => server.stop(true));

async function alertFor(baseURL: string | null, msg: string | null) {
    const heartbeat = Object.freeze({ monitorID: 7, status: 0, msg });
    const provider = await testRegistry(baseURL).get("PagerTree");
    await provider?.send({ type: "PagerTree", pagertreeIntegrationUrl: url }, "Shop is down", monitor, heartbeat);
    // Other providers get the same object.
    expect(heartbeat).toEqual({ monitorID: 7, status: 0, msg });
    return requests[0].heartbeat;
}

describe("the link in a PagerTree alert", () => {
    test("is the last line of the description", async () => {
        expect(await alertFor("https://monitor.test", "timeout")).toEqual({
            monitorID: 7,
            status: 0,
            msg: "timeout\nhttps://monitor.test/dashboard/7",
        });
    });

    test("adds no empty line", async () => {
        expect(await alertFor("https://monitor.test", null)).toMatchObject({ msg: "https://monitor.test/dashboard/7" });
    });

    test.each([null, ""])("is left out with the base URL %p", async (baseURL) => {
        expect(await alertFor(baseURL, "timeout")).toEqual({ monitorID: 7, status: 0, msg: "timeout" });
    });
});
