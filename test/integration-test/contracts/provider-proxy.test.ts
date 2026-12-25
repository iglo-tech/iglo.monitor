import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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

const countErrors = (server: ContractServer) => server.output().split("its text is hidden").length - 1;

describe("a proxy with a login", () => {
    const user = "proxyUser7";
    const password = "proxyPassword8";
    let server: ContractServer;
    let client: Client;

    beforeAll(async () => {
        const address = notificationProxy.proxyUrl.replace("http://", `http://${user}:${password}@`);
        ({ server, client } = await ContractServer.startWithAdmin({ env: { NOTIFICATION_PROXY: address } }));
    });

    afterAll(() => server?.dispose());

    test.each([
        ["the user name", user, false],
        ["the password", password, false],
        ["the header", Buffer.from(`${user}:${password}`).toString("base64"), false],
        ["something else", "no route", true],
    ])("answers with %s", async (_name, text, isShown) => {
        notificationProxy.requests.length = 0;
        notificationProxy.respond = () => new Response(`denied: ${text}`, { status: 502 });
        const message = {
            name: "Contract",
            type: "webhook",
            webhookURL: "http://service.test/",
            webhookContentType: "json",
        };
        const { ok, msg } = Object(await client.request("testNotification", message));
        expect(notificationProxy.requests).toHaveLength(1);
        expect(ok).toBe(false);
        expect(msg).toContain("HTTP 502");
        expect(String(msg).includes(text)).toBe(isShown);
    });

    test("is not in the output of the server", async () => {
        const deadline = performance.now() + 5000;
        while (countErrors(server) < 4 && performance.now() < deadline) {
            await Bun.sleep(20);
        }
        expect(countErrors(server)).toBe(4);
        const login = Buffer.from(`${user}:${password}`).toString("base64");
        expect([user, password, login].filter((part) => server.output().includes(part))).toEqual([]);
    });
});

// Apprise takes the proxies from its environment, and never the one for notifications.
describe("Apprise with proxies that have a login", () => {
    const logins = {
        HTTP_PROXY: ["upperUser1", "upperPassword2"],
        http_proxy: ["lowerUser3", "lowerPassword4"],
        https_proxy: ["secureUser5", "securePassword6"],
        ALL_PROXY: ["otherUser7", "otherPassword8"],
    };
    const parts = Object.entries(logins).flatMap(([name, [user = "", password = ""]]) => [
        [`the user name of ${name}`, user],
        [`the password of ${name}`, password],
        [`the header of ${name}`, Buffer.from(`${user}:${password}`).toString("base64")],
    ]);
    let server: ContractServer;
    let client: Client;

    beforeAll(async () => {
        const { host } = new URL(notificationProxy.proxyUrl);
        const env = Object.fromEntries(
            Object.entries(logins).map(([name, [user, password]]) => [name, `http://${user}:${password}@${host}`])
        );
        ({ server, client } = await ContractServer.startWithAdmin({
            env: { ...env, NOTIFICATION_PROXY: notificationProxy.proxyUrl },
            programs: { apprise: 'cat "$HOME/answer"; exit 1' },
        }));
    });

    afterAll(() => server?.dispose());

    const answerWith = (text: string) => {
        fs.writeFileSync(path.join(server.dataDir, "answer"), `ERROR: denied: ${text}\n`);
        return client.request("testNotification", {
            name: "Contract",
            type: "apprise",
            appriseURL: "json://target.test",
        });
    };

    test.each(parts)("does not show %s", async (_name, text) => {
        expect(await answerWith(text)).toEqual({ ok: false, msg: "Apprise failed with exit code 1" });
        expect(server.output()).not.toContain(text);
    });

    test("shows another answer", async () => {
        expect(await answerWith("no route")).toEqual({
            ok: false,
            msg: "Apprise failed with exit code 1: ERROR: denied: no route",
        });
    });
});
