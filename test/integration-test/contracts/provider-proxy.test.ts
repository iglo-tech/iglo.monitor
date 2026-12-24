import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer } from "./harness";
import type { Client } from "./harness";
import { OutboundStub } from "./outbound-stub";
import { defaultAnswer, notificationOf } from "./provider-recording";
import { httpProviders } from "./providers";

setDefaultTimeout(60_000);

/** The proxy for notifications only. The stub of the server stands in for the proxy of all other requests. */
const notificationProxy = new OutboundStub();

afterAll(() => notificationProxy.stop());

/** The configurations whose test message does not go through the proxy for notifications. */
async function sentDirectly(server: ContractServer, client: Client, names: Array<string>) {
    const direct: Array<string> = [];
    for (const name of names) {
        const { config, answer } = httpProviders.get(name) ?? { config: {} };
        notificationProxy.requests.length = 0;
        server.outbound.requests.length = 0;
        notificationProxy.respond = answer ?? defaultAnswer;
        server.outbound.respond = answer ?? defaultAnswer;
        expect(await client.request("testNotification", notificationOf(name, config))).toMatchObject({ ok: true });
        const counts = [notificationProxy.requests.length, server.outbound.requests.length];
        // No provider sends some of its requests through one proxy and some through the other.
        // Bug #436: SMSEagle sends nothing with settings from an older version.
        expect([name, counts.filter((count) => count > 0).length]).toEqual([name, name === "SMSEagle/old" ? 0 : 1]);
        if (counts[1] > 0) {
            direct.push(name);
        }
    }
    return direct;
}

describe.each([
    [
        "notification_proxy",
        { notification_proxy: notificationProxy.proxyUrl, NOTIFICATION_PROXY: "http://127.0.0.1:1" },
    ],
    ["NOTIFICATION_PROXY", { NOTIFICATION_PROXY: notificationProxy.proxyUrl }],
])("the proxy in %s", (_name, env) => {
    let server: ContractServer;
    let client: Client;

    beforeAll(async () => {
        ({ server, client } = await ContractServer.startWithAdmin({ env }));
    });

    afterAll(() => server?.dispose());

    test("gets the requests of every provider but these", async () => {
        // Bug #412: these providers ignore it.
        expect(await sentDirectly(server, client, [...httpProviders.keys()])).toMatchInlineSnapshot(`
          [
            "FlashDuty",
            "FlashDuty/address",
            "PagerDuty",
            "PagerDuty/minimal",
            "PagerDuty/unresolved",
            "PagerTree",
            "PagerTree/minimal",
            "Splunk",
            "Splunk/minimal",
            "Splunk/unresolved",
            "bale",
            "FlashDuty/form",
            "PagerDuty/form",
            "PagerTree/form",
            "Splunk/form",
            "bale/form",
          ]
        `);
    });
});
