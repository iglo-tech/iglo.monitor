import { afterAll, beforeAll, describe, expect, setDefaultTimeout } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import type { OutboundRequest } from "./outbound-stub";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import {
    defaultAnswer,
    domainAnswers,
    inFixedOrder,
    localPorts,
    notificationOf,
    recordings,
    shapes,
} from "./provider-recording";
import { httpProviders } from "./providers";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
/** Its certificate is the only one that a test reads, because the server does not ask its proxy for one. */
let secure: Bun.Server<undefined>;
let webStatus = 200;
/** An alert is due again for a limit below the last one. */
let limit = 1_000_000;
const pushToken = "service";
const monitors = { certificate: 0, domain: 0, web: 0, port: 0, group: 0, localhost: 0, intranet: 0 };

/** The requests of the monitors themselves. */
const answers = new Map<string, () => Response | Promise<Response>>([
    ...domainAnswers,
    [
        "http://monitored.test/page?a=1&b=2",
        async () => {
            // Some providers treat a response time of 0 as missing.
            await Bun.sleep(5);
            return new Response("ok", { status: webStatus });
        },
    ],
    ["http://intranet/", () => new Response("", { status: 503 })],
]);

const useAnswer = (answer: (request: OutboundRequest) => Response) => {
    server.outbound.respond = (request) => (answers.get(request.url) ?? answer)(request);
};
const sentRequests = () => server.outbound.requests.splice(0).filter(({ url }) => !answers.has(url));

const add = async (values: Fields) => number(record(await client.request("add", monitorPayload(values))).monitorID);

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({ env: { TZ: "Asia/Tokyo" } }));
    secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response("ok") });
    localPorts.add(Number(secure.port));
    useAnswer(defaultAnswer);
    await client.request("addNotification", { name: "Contract", type: "webhook" }, null);
    const common = { interval: 3600, active: false, notificationIDList: { 1: true } };
    // Nothing below a paused group is checked.
    const parent = await add({ type: "group", name: "Group", interval: 3600 });
    monitors.certificate = await add({
        ...common,
        name: "Certificate",
        url: `https://localhost:${secure.port}/`,
        expiryNotification: true,
    });
    monitors.domain = await add({
        ...common,
        name: "Domain",
        url: "http://example.com/",
        domainExpiryNotification: true,
    });
    monitors.web = await add({ ...common, name: "Web & <shop>", url: "http://monitored.test/page?a=1&b=2", parent });
    monitors.port = await add({ ...common, name: "Port", type: "port", hostname: "127.0.0.1", port: 1, url: null });
    // A group has no address: the form leaves its default behind, and the host and port of the type chosen before.
    const leftovers = { url: "https://", hostname: "old.test", port: 53 };
    monitors.group = await add({ ...common, name: "Services", type: "group", ...leftovers });
    await add({ name: "Service", type: "push", interval: 3600, pushToken, parent: monitors.group });
    for (const [name, color, value] of [
        ["team", "#2563EB", "web"],
        ["prod", "#DC2626", ""],
    ]) {
        const { tag } = record(await client.request("addTag", { name, color }));
        await client.request("addMonitorTag", number(record(tag).id), monitors.web, value);
    }
    monitors.localhost = await add({ ...common, name: "Localhost", url: "http://localhost:1/" });
    monitors.intranet = await add({ ...common, name: "Intranet", url: "http://intranet/" });
});

afterAll(async () => {
    await server?.dispose();
    await secure?.stop(true);
});

const count = (type: string) => server.query("SELECT id FROM notification_sent_history WHERE type LIKE ?", type).length;

/** Makes the notification use a provider while no monitor runs. The next expiry alerts are due again. */
async function configure(name: string, config: Fields) {
    limit--;
    const limits = { tlsExpiryNotifyDays: [limit], domainExpiryNotifyDays: [limit] };
    const replies = await Promise.all([
        client.request("addNotification", notificationOf(name, config), 1),
        client.request("setSettings", limits, ""),
        ...Object.values(monitors).map((id) => client.request("pauseMonitor", id)),
    ]);
    expect(replies.filter((reply) => record(reply).ok !== true)).toEqual([]);
    sentRequests();
}

/** Lets a monitor check at once, and returns the requests of its alert. */
async function check(monitor: number, isDone: () => boolean) {
    const start = server.output().length;
    const [reply, recorded] = await Promise.allSettled([
        client.request("resumeMonitor", monitor),
        until(isDone, "the alert was not recorded"),
    ]);
    if (recorded.status === "rejected") {
        // Its cause was seen only once (#236), so the error shows what this monitor did since the start.
        const isRelated = new RegExp(String.raw`Monitor:? #?${monitor}\b|ERROR|Contract`);
        const lines = server.output().slice(start).split("\n");
        const beats = server.query("SELECT status, time, msg FROM heartbeat WHERE monitor_id = ? ORDER BY id", monitor);
        throw new Error(
            [
                String(recorded.reason),
                `The reply: ${JSON.stringify(reply)}`,
                `Requests since the start: ${JSON.stringify(sentRequests().map(({ method, url }) => `${method} ${url}`))}`,
                `Heartbeats: ${JSON.stringify(beats)}`,
                ...lines.filter((line) => isRelated.test(line)),
            ].join("\n")
        );
    }
    expect(reply).toMatchObject({ status: "fulfilled", value: { ok: true } });
    return sentRequests();
}

async function alert(monitor: number, type: string) {
    const before = count(type);
    return check(monitor, () => count(type) > before);
}

const recorded = recordings(import.meta.path);

/** Records what each of these providers sends in `send`. */
function describeRequests(
    title: string,
    isIncluded: (name: string) => boolean,
    send: () => Promise<Record<string, Array<OutboundRequest>>>,
    primaryBaseURL = "https://monitor.test"
) {
    describe(title, () => {
        beforeAll(async () => {
            expect(await client.request("setSettings", { primaryBaseURL }, "")).toMatchObject({ ok: true });
        });

        for (const [name, { config, answer, isParallel }] of httpProviders) {
            // What the form adds to the settings does not depend on the kind of message.
            if (name.endsWith("/form") || !isIncluded(name)) {
                continue;
            }
            recorded.testMessages(title, name, async () => {
                useAnswer(answer ?? defaultAnswer);
                const since = Date.now();
                await configure(name, config);
                const sent = Object.entries(await send());
                return Object.fromEntries(
                    sent.map(([message, requests]) => [
                        message,
                        shapes(isParallel ? inFixedOrder(requests) : requests, since),
                    ])
                );
            });
        }
    });
}

const sendExpiry = async () => ({
    certificate: await alert(monitors.certificate, "certificate"),
    domain: await alert(monitors.domain, "domain:%"),
});

describeRequests("the requests for a certificate and a domain that expire", () => true, sendExpiry);

/** Replaces the response time, which is different in every run. It is not longer than the whole check. */
function hidePing(text: string, elapsed: number) {
    const hide = (match: string, ping: string) => (Number(ping) <= elapsed ? match.replace(ping, "123456") : match);
    return (
        text
            .replaceAll(/(?<="(?:ping|responseTime)": ?|%22ping%22%3A)(\d+)/g, hide)
            .replaceAll(/\b(\d+) ?ms\b/g, hide)
            // Notifery takes it as a duration.
            .replaceAll(/(?<="duration": ?)(\d+)(?=\})/g, hide)
    );
}

/** Providers that send the address, the tags, the group or the ID of a monitor, or all of it. */
const describesMonitor =
    /^(alerta|discord|FlashDuty|fluxer|Google|mattermost|ntfy|PagerDuty|PagerTree|SevenIO|SIGNL4|slack|Splunk|squadcast|teams|telegram|webhook|Whatsapp360|ZohoCliq)/;

const lastDelivery = (monitor: number) =>
    server.row("SELECT last_notification_at AS time FROM monitor_notification WHERE monitor_id = ?", monitor).time;

/** Lets a monitor check at once, and returns the requests of the alert that follows. */
async function deliver(monitor: number) {
    const before = lastDelivery(monitor);
    const start = performance.now();
    const requests = await check(monitor, () => lastDelivery(monitor) !== before);
    const elapsed = Math.ceil(performance.now() - start);
    await client.request("pauseMonitor", monitor);
    const hide = (text: string) => hidePing(text, elapsed);
    return requests.map(({ url, body, ...request }) => ({ ...request, url: hide(url), body: hide(body) }));
}

/** Lets the web monitor get this status, and returns the requests of its alert. */
function deliverWeb(status: number) {
    webStatus = status;
    return deliver(monitors.web);
}

/** Returns the requests of the alerts when the web monitor goes down and up. */
async function deliverDownAndUp() {
    // A failed test can leave it down. Without its heartbeats it goes down again.
    expect(await client.request("clearHeartbeats", monitors.web)).toEqual({ ok: true });
    return { down: await deliverWeb(503), up: await deliverWeb(200) };
}

describeRequests(
    "the requests for a web monitor in a group with tags that goes down and up",
    (name) => describesMonitor.test(name),
    deliverDownAndUp
);

/** Lets the only monitor in the group get this status, and returns the requests of the alert for the group. */
async function deliverGroup(status: "down" | "up") {
    // The monitor reports only while the group runs. The group has checked its old status before that.
    const checks = () => server.query("SELECT id FROM heartbeat WHERE monitor_id = ?", monitors.group).length;
    const before = checks();
    await check(monitors.group, () => checks() > before);
    const response = await fetch(`${server.url}/api/push/${pushToken}?status=${status}&msg=${status}`);
    expect(await response.json()).toEqual({ ok: true });
    await client.request("pauseMonitor", monitors.group);
    return deliver(monitors.group);
}

describeRequests(
    "the requests for a port and a group that go down",
    (name) => describesMonitor.test(name),
    async () => {
        // The port is always down. Without its heartbeats it goes down again.
        expect(await client.request("clearHeartbeats", monitors.port)).toEqual({ ok: true });
        const port = await deliver(monitors.port);
        const group = await deliverGroup("down");
        await deliverGroup("up");
        return { port, group };
    }
);

// A group answers in 0 or 1 ms, and most providers take 0 for a missing time. These two do not.
describeRequests(
    "the requests for a group that goes up",
    (name) => /^(discord|fluxer)/.test(name),
    async () => {
        await deliverGroup("down");
        return { group: await deliverGroup("up") };
    }
);

// Slack links to an address only if its host is `localhost` or has a dot.
describeRequests(
    "the requests for a host without a dot",
    (name) => name === "slack",
    async () => ({ localhost: await deliver(monitors.localhost), intranet: await deliver(monitors.intranet) })
);

/** Providers that link to the page of a monitor. */
const linksToMonitor =
    /^(AlertNow|FlashDuty|GoogleChat|HeiiOnCall|PagerDuty|PagerTree|Splunk|notifery|pushover|rocket\.chat|slack|stackfield|teams)$/;

describeRequests(
    "the requests without an address of the server",
    (name) => linksToMonitor.test(name),
    async () => ({ ...(await deliverDownAndUp()), ...(await sendExpiry()) }),
    ""
);

describeRequests(
    "the requests without any address",
    (name) => name === "slack",
    async () => {
        expect(await client.request("clearHeartbeats", monitors.port)).toEqual({ ok: true });
        return { port: await deliver(monitors.port) };
    },
    ""
);

recorded.testNames();
