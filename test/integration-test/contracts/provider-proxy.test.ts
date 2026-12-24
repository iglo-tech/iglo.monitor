import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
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
        expect([name, counts.filter((count) => count > 0).length]).toEqual([name, 1]);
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
    ["NOTIFICATION_PROXY without a scheme", { NOTIFICATION_PROXY: notificationProxy.proxyUrl.replace("http://", "") }],
])("the proxy in %s", (_name, env) => {
    let server: ContractServer;
    let client: Client;

    beforeAll(async () => {
        ({ server, client } = await ContractServer.startWithAdmin({ env }));
    });

    afterAll(() => server?.dispose());

    test("gets the requests of every provider", async () => {
        expect(await sentDirectly(server, client, [...httpProviders.keys()])).toEqual([]);
    });

    test("gets the messages of Web push", async () => {
        await client.request("getWebpushVapidPublicKey");
        const browser = createECDH("prime256v1");
        const subscription = {
            endpoint: "https://push.test/subscription",
            keys: {
                p256dh: browser.generateKeys("base64url"),
                auth: randomBytes(16).toString("base64url"),
            },
        };
        notificationProxy.requests.length = 0;
        server.outbound.requests.length = 0;
        notificationProxy.respond = () => new Response("", { status: 201 });
        const message = { name: "Contract", type: "Webpush", subscription };
        expect(await client.request("testNotification", message)).toEqual({ ok: true, msg: "Sent Successfully." });
        expect(notificationProxy.requests).toMatchObject([{ method: "POST", url: subscription.endpoint }]);
        expect(server.outbound.requests).toEqual([]);
    });
});
