import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record, until } from "./harness";
import type { Client, Fields } from "./harness";
import type { OutboundRequest } from "./outbound-stub";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import { defaultAnswer, domainAnswers, notificationOf, shape } from "./provider-recording";
import { httpProviders } from "./providers";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
/** Its certificate is the only one that a test reads, because the server does not ask its proxy for one. */
let secure: Bun.Server<undefined>;
let webStatus = 200;
/** An alert is due again for a limit below the last one. */
let limit = 1_000_000;
const monitors = { certificate: 0, domain: 0, web: 0 };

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
]);

const useAnswer = (answer: (request: OutboundRequest) => Response) => {
    server.outbound.respond = (request) => (answers.get(request.url) ?? answer)(request);
};
const sentRequests = () => server.outbound.requests.splice(0).filter(({ url }) => !answers.has(url));

const add = async (values: Fields) => number(record(await client.request("add", monitorPayload(values))).monitorID);

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({ env: { TZ: "Asia/Tokyo" } }));
    secure = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: stubCertificate, fetch: () => new Response("ok") });
    useAnswer(defaultAnswer);
    await client.request("setSettings", { primaryBaseURL: "https://monitor.test" }, "");
    await client.request("addNotification", { name: "Contract", type: "webhook" }, null);
    const common = { interval: 3600, active: false, notificationIDList: { 1: true } };
    const parent = await add({ type: "group", name: "Group", active: false });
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
    for (const [name, color, value] of [
        ["team", "#2563EB", "web"],
        ["prod", "#DC2626", ""],
    ]) {
        const { tag } = record(await client.request("addTag", { name, color }));
        await client.request("addMonitorTag", number(record(tag).id), monitors.web, value);
    }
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
    await Promise.all([client.request("resumeMonitor", monitor), until(isDone, "the alert was not recorded")]);
    return sentRequests();
}

async function alert(monitor: number, type: string) {
    const before = count(type);
    return (await check(monitor, () => count(type) > before)).map(shape);
}

describe("the requests for a certificate and a domain that expire", () => {
    for (const [name, { config, answer }] of httpProviders) {
        test(name, async () => {
            useAnswer(answer ?? defaultAnswer);
            await configure(name, config);
            const certificate = await alert(monitors.certificate, "certificate");
            const domain = await alert(monitors.domain, "domain:%");
            expect({ certificate, domain }).toMatchSnapshot();
        });
    }
});

/** Replaces the response time, which is different in every run. */
const hidePing = (text: string) =>
    text
        .replaceAll(/("(?:ping|responseTime)": ?|%22ping%22%3A)\d+/g, "$1123456")
        .replaceAll(/\b\d+( ?ms)\b/g, "123456$1");

/** Providers that send the address, the tags, the group or the ID of a monitor, or all of it. */
const describesMonitor =
    /^(alerta|discord|fluxer|Google|mattermost|ntfy|PagerDuty|PagerTree|SevenIO|SIGNL4|slack|Splunk|squadcast|teams|telegram|webhook|Whatsapp360|ZohoCliq)/;

const lastDelivery = () =>
    server.row("SELECT last_notification_at AS time FROM monitor_notification WHERE monitor_id = ?", monitors.web).time;

/** Lets the web monitor get this status, and returns the requests of its alert. */
async function deliver(status: number) {
    webStatus = status;
    const before = lastDelivery();
    const requests = await check(monitors.web, () => lastDelivery() !== before);
    await client.request("pauseMonitor", monitors.web);
    return requests.map(({ url, body, ...request }) => shape({ ...request, url: hidePing(url), body: hidePing(body) }));
}

describe("the requests for a web monitor in a group with tags that goes down and up", () => {
    for (const [name, { config, answer }] of httpProviders) {
        if (!describesMonitor.test(name)) {
            continue;
        }
        test(name, async () => {
            useAnswer(answer ?? defaultAnswer);
            await configure(name, config);
            const down = await deliver(503);
            const up = await deliver(200);
            expect({ down, up }).toMatchSnapshot();
        });
    }
});
