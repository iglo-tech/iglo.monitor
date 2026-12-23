import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ContractServer, projectRoot, record, string, until } from "./harness";
import type { Client, Fields } from "./harness";
import type { OutboundRequest } from "./outbound-stub";
import { monitorPayload } from "./payloads";
import { httpProviders, otherProviders } from "./providers";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
const pushToken = "providers";

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({ env: { TZ: "Asia/Tokyo" } }));
    await client.request("setSettings", { primaryBaseURL: "https://monitor.test" }, "");
    await client.request("getWebpushVapidPublicKey");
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

/** Replaces what is different in every run, but keeps its format visible. */
function stable(text: string) {
    return text
        .replaceAll(/\d{4}-\d\d-\d\dT\d\d(:|%3A)\d\d\1\d\d\.\d{3}Z/g, "<ISO time>")
        .replaceAll(/\d{4}-\d\d-\d\d( |\+|%20)\d\d(:|%3A)\d\d\2\d\d\.\d{3}/g, "<UTC time>")
        .replaceAll(/\d{4}-\d\d-\d\d( |\+|%20)\d\d(:|%3A)\d\d\2\d\d/g, "<local time>")
        .replaceAll(/("duration": ?)\d+(?=, ?"retries")/g, '$1"<duration>"')
        .replaceAll(/("Downtime Duration", ?"value": ?")\d+s(?=")/g, "$1<duration>")
        .replace(/(random_id=)\d+/, "$1<random>")
        .replaceAll(/\b1[789]\d{11}\b/g, "<milliseconds>")
        .replaceAll(/\b1[789]\d{8}\b/g, (seconds) => {
            const hours = Math.round((Number(seconds) * 1000 - Date.now()) / 3_600_000);
            return hours === 0 ? "<seconds>" : `<seconds, ${hours} h off>`;
        })
        .replaceAll(/\b20\d{6}\b/g, "<date>")
        .replace(/(\/send\/m\.room\.message\/).+/, "$1<random>")
        .replace(/(SignatureNonce=)[\d.e-]+/, "$1<random>")
        .replace(/("alert_key": ?")(?!1")\w+/, "$1<random>")
        .replace(/((?:Signature|sign)=)[^&]+/, "$1<signature>")
        .replaceAll(/iglo\.monitor\/\d+\.\d+\.\d+[\w.-]*/g, "iglo.monitor/<version>");
}

function readBody({ body, headers }: OutboundRequest) {
    const boundary = headers["content-type"]?.match(/boundary=(\S+)/)?.[1];
    if (boundary) {
        return stable(body.replaceAll(boundary, "<boundary>")).split("\r\n");
    }
    const isObject = headers["content-type"]?.includes("json") && /^\s*[[{]/.test(body);
    const parsed: unknown = isObject ? JSON.parse(stable(body)) : stable(body);
    return parsed;
}

function shape(request: OutboundRequest) {
    const transport = new Set(["accept-encoding", "connection", "host", "proxy-connection", "content-length"]);
    const random = new Set(["x-nextcloud-talk-bot-random", "x-nextcloud-talk-bot-signature"]);
    const headers = Object.entries(request.headers)
        .filter(([name]) => !transport.has(name))
        .map(([name, value]) => [
            name,
            random.has(name) ? "<random>" : stable(value).replace(/boundary=\S+/, "boundary=<boundary>"),
        ]);
    return {
        request: `${request.method} ${stable(request.url)}`,
        headers: Object.fromEntries(headers),
        ...(request.body && { body: readBody(request) }),
    };
}

const notificationOf = (name: string, config: Fields) => ({
    name: "Contract",
    type: name.split("/")[0],
    ...config,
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
    // Bug #239: SMSIR replies before it sends. The fix makes this wait unnecessary.
    const taken = async () => {
        if (name === "smsir") {
            await until(() => requests.length > 0, "SMSIR did not send");
        }
        return requests.splice(0);
    };
    const tested = await sendTest(name, config);
    const test = await taken();
    const before = lastDelivery();
    await alert("down");
    const isDelivered = lastDelivery() !== before;
    const down = await taken();
    await alert("up");
    const up = await taken();
    return { tested, isDelivered, sent: { test, down, up } };
}

test("every provider that the frontend offers has a recorded configuration", () => {
    const source = fs.readFileSync(path.join(projectRoot, "src/notification-provider-metadata.ts"), "utf8");
    const offered = [...source.matchAll(/^ {4}"?([\w.]+)"?: \{\s+module: /gm)].map(([, name]) => name);
    const recorded = [...[...httpProviders.keys()].map((name) => name.split("/")[0]), ...otherProviders];
    expect(offered.length).toBeGreaterThan(80);
    expect([...new Set(recorded)].sort()).toEqual([...offered].sort());
});

describe("the requests for a test message, a down alert and an up alert", () => {
    for (const [name, { config, answer }] of httpProviders) {
        test(name, async () => {
            server.outbound.respond = answer ?? (() => Response.json({ ok: true, success: true, code: 200 }));
            const { tested, isDelivered, sent } = await deliver(name, config);
            if (name === "matrix") {
                // A homeserver drops a message whose transaction ID it has seen.
                const ids = [sent.test, sent.down, sent.up].map(([{ url }]) => url.split("/").at(-1));
                expect(new Set(ids).size).toBe(3);
            }
            expect(tested).toEqual({ ok: true, msg: expect.anything() });
            expect(isDelivered).toBe(true);
            expect({
                test: sent.test.map(shape),
                down: sent.down.map(shape),
                up: sent.up.map(shape),
            }).toMatchSnapshot();
        });
    }
});

test("a refused request is an error for the test message", async () => {
    server.outbound.respond = () => new Response("refused by the service", { status: 403 });
    const replies = await Promise.all(
        [...httpProviders].map(async ([name, { config }]) => ({ name, reply: await sendTest(name, config) }))
    );
    const refused = { ok: false, msg: expect.stringMatching(/./) };
    // Bug #239: SMSIR does not wait for the answer. The fix makes its reply the same as the others.
    expect(replies).toEqual(
        replies.map(({ name }) => ({
            name,
            reply: name === "smsir" ? { ok: true, msg: "Sent Successfully." } : refused,
        }))
    );
});

/** Encodes the signs that encodeURIComponent keeps as well. */
const encode = (text: string) =>
    encodeURIComponent(text).replaceAll(/[!*'()]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);

/** Sends a test message and returns its first request. */
const firstRequest = async (name: string) => {
    const provider = httpProviders.get(name);
    if (!provider?.answer) {
        throw new Error(`${name} has no recorded answer`);
    }
    server.outbound.respond = provider.answer;
    server.outbound.requests.length = 0;
    expect(await sendTest(name, provider.config)).toMatchObject({ ok: true });
    return server.outbound.requests[0];
};

describe("signatures", () => {
    test("AliyunSMS signs the sorted parameters", async () => {
        const parameters = new URLSearchParams((await firstRequest("AliyunSMS")).body);
        const signature = parameters.get("Signature");
        parameters.delete("Signature");
        const sorted = [...parameters].sort(([a], [b]) => (a < b ? -1 : 1));
        const query = sorted.map(([key, value]) => `${encode(key)}=${encode(value)}`).join("&");
        const text = `POST&%2F&${encodeURIComponent(query)}`;
        expect(signature).toBe(createHmac("sha1", "secret&").update(text).digest("base64"));
    });

    test("DingDing signs the time", async () => {
        const { searchParams } = new URL((await firstRequest("DingDing")).url);
        const time = searchParams.get("timestamp");
        const expected = createHmac("sha256", "secret").update(`${time}\nsecret`).digest("base64");
        expect(searchParams.get("sign")).toBe(expected);
    });

    test("Nextcloud Talk signs a random value and the message", async () => {
        const { headers, body } = await firstRequest("nextcloudtalk");
        const random = headers["x-nextcloud-talk-bot-random"];
        expect(random).toMatch(/^[0-9a-f]{64}$/);
        const message = string(record(JSON.parse(body)).message);
        expect(headers["x-nextcloud-talk-bot-signature"]).toBe(
            createHmac("sha256", "secret").update(`${random}${message}`).digest("hex")
        );
    });
});
