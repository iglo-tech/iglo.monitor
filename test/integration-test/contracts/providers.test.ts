import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ContractServer, projectRoot, record } from "./harness";
import type { Client, Fields } from "./harness";
import type { OutboundRequest } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import { defaultAnswer, inFixedOrder, notificationOf, recordings, shapes } from "./provider-recording";
import { httpProviders, otherProviders } from "./providers";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
const pushToken = "providers";

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({ env: { TZ: "Asia/Tokyo" } }));
    await client.request("setSettings", { primaryBaseURL: "https://monitor.test" }, "");
    // One monitor and one notification for all providers, so that their IDs do not depend on the order of the tests.
    await client.request("addNotification", { name: "Contract", type: "webhook" }, null);
    await client.request("add", monitor);
});

afterAll(() => server?.dispose());

const monitor = monitorPayload({
    name: "Contract",
    type: "push",
    description: "Description",
    pushToken,
    interval: 3600,
    notificationIDList: { 1: true },
});

/** Makes the notification use a provider, and clears the state of the monitor. */
async function configure(name: string, config: Fields) {
    expect(await client.request("addNotification", notificationOf(name, config), 1)).toMatchObject({ ok: true });
    expect(await client.request("clearHeartbeats", 1)).toEqual({ ok: true });
}

const alerts = { down: "status=down&msg=broken", up: "status=up&msg=fixed&ping=12" };
const alert = async (status: keyof typeof alerts) => {
    const response = await fetch(`${server.url}/api/push/${pushToken}?${alerts[status]}`);
    expect(await response.json()).toEqual({ ok: true });
};
const sendTest = (name: string, config: Fields) => client.request("testNotification", notificationOf(name, config));
const lastDelivery = () => server.row("SELECT last_notification_at AS time FROM monitor_notification").time;

/** Sends the test message, a down alert and an up alert, and returns the requests of each. */
async function deliver(name: string, config: Fields) {
    await configure(name, config);
    const { requests } = server.outbound;
    requests.length = 0;
    const taken = () => requests.splice(0);
    const deliverAlert = async (status: keyof typeof alerts) => {
        const before = lastDelivery();
        await alert(status);
        expect([status, lastDelivery()]).not.toEqual([status, before]);
        return taken();
    };
    expect(await sendTest(name, config)).toMatchObject({ ok: true });
    return { test: taken(), down: await deliverAlert("down"), up: await deliverAlert("up") };
}

test("every provider that the frontend offers has a recorded configuration", () => {
    const source = fs.readFileSync(path.join(projectRoot, "src/notification-provider-metadata.ts"), "utf8");
    const offered = [...source.matchAll(/^ {4}"?([\w.]+)"?: \{\s+module: /gm)].map(([, name]) => name);
    const recorded = [...[...httpProviders.keys()].map((name) => name.split("/")[0]), ...otherProviders];
    expect(offered.length).toBeGreaterThan(80);
    expect([...new Set(recorded)].sort()).toEqual([...offered].sort());
});

const recorded = recordings(import.meta.path);
const messages = "the requests for a test message, a down alert and an up alert";

describe(messages, () => {
    for (const [name, { config, answer, isParallel }] of httpProviders) {
        recorded.testMessages(messages, name, async () => {
            server.outbound.respond = answer ?? defaultAnswer;
            const since = Date.now();
            const { test, down, up } = await deliver(name, config);
            if (name === "matrix") {
                // A homeserver drops a message whose transaction ID it has seen.
                const ids = [test, down, up].map(([{ url }]) => url.split("/").at(-1));
                expect(new Set(ids).size).toBe(3);
            }
            const shape = (requests: Array<OutboundRequest>) =>
                shapes(isParallel ? inFixedOrder(requests) : requests, since);
            return { test: shape(test), down: shape(down), up: shape(up) };
        });
    }
});

test("a refused alert does not count as delivered", async () => {
    server.outbound.respond = () => new Response("", { status: 500 });
    await configure("webhook", { webhookURL: "https://webhook.test/hook" });
    const before = lastDelivery();
    await alert("down");
    expect(lastDelivery()).toBe(before);
});

test.each([
    ["slack", "slackbutton"],
    ["rocket.chat", "rocketbutton"],
])("%s moves the address in its old setting %s to the settings of the server", async (name, setting) => {
    const provider = httpProviders.get(`${name}/minimal`);
    const primaryBaseURL = async () => record(record(await client.request("getSettings")).data).primaryBaseURL;
    server.outbound.respond = defaultAnswer;
    await client.request("setSettings", { primaryBaseURL: "" }, "");
    await configure(name, record(provider?.config));
    await alert("down");
    expect(await primaryBaseURL()).toBe("");
    await configure(name, { ...provider?.config, [setting]: "https://old.test" });
    await alert("down");
    expect(await primaryBaseURL()).toBe("https://old.test");
    await configure(name, { ...provider?.config, [setting]: "https://other.test" });
    await alert("down");
    expect(await primaryBaseURL()).toBe("https://old.test");
});

test.each(["discord", "fluxer"])("%s says how long the monitor was down", async (name) => {
    const provider = httpProviders.get(name);
    const durationOf = async (seconds: number) => {
        await configure(name, record(provider?.config));
        await alert("down");
        const time = new Date(Date.now() - seconds * 1000).toISOString().replace("T", " ").replace("Z", "");
        server.execute("UPDATE heartbeat SET time = ? WHERE status = 0", time);
        server.outbound.requests.length = 0;
        await alert("up");
        const message = server.outbound.requests.at(-1);
        return message?.body.match(/"Downtime Duration","value":"([^"]*)"/)?.[1];
    };
    server.outbound.respond = defaultAnswer;
    expect(await durationOf(2 * 3600 + 3 * 60 + 5)).toBe("2h 3m");
    expect(await durationOf(3 * 3600 + 10)).toBe("3h");
    expect(await durationOf(4 * 60 + 5)).toMatch(/^4m [5-9]s$/);
    expect(await durationOf(5 * 60)).toMatch(/^5m( [1-9]s)?$/);
});

const recovery = "the requests for a recovery without a response time after the events were cleared";

describe(recovery, () => {
    for (const name of ["discord", "fluxer"]) {
        recorded.test(recovery, name, async () => {
            server.outbound.respond = defaultAnswer;
            const since = Date.now();
            await configure(name, record(httpProviders.get(name)?.config));
            await alert("down");
            expect(await client.request("clearEvents", 1)).toEqual({ ok: true });
            server.outbound.requests.length = 0;
            const response = await fetch(`${server.url}/api/push/${pushToken}?status=up&msg=fixed`);
            expect(await response.json()).toEqual({ ok: true });
            return shapes(server.outbound.requests.splice(0), since);
        });
    }
});

test.each([
    ["promosms", "text", 159],
    ["promosms/long", "text", 639],
    ["SMSPartner", "message", 639],
    ["Teltonika", "message", 159],
])("%s cuts a long message", async (name, field, length) => {
    const { config, answer } = httpProviders.get(name) ?? { config: {} };
    server.outbound.respond = answer ?? defaultAnswer;
    await configure(name, config);
    server.outbound.requests.length = 0;
    const response = await fetch(`${server.url}/api/push/${pushToken}?status=down&msg=${"x".repeat(1000)}`);
    expect(await response.json()).toEqual({ ok: true });
    const text = server.outbound.requests.at(-1)?.body.match(new RegExp(`"${field}":"([^"]*)"`))?.[1];
    expect(text).toHaveLength(length);
});

recorded.testNames();
