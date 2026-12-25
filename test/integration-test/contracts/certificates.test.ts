import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ContractServer, number, record, string, until } from "./harness";
import type { Client, Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8");
const renewedCertificate = { key: fixture("address.key"), cert: fixture("address.crt") };
/** A certificate and its issuer, which ends 50 years earlier. */
const chain = { key: fixture("chain.key"), cert: fixture("chain.crt") };

const serve = (tls: typeof stubCertificate) =>
    Bun.serve({ hostname: "127.0.0.1", port: 0, tls, fetch: () => new Response("ok") });
const site = serve(stubCertificate);
const renewedSite = serve(renewedCertificate);
const chainSite = serve(chain);
const addressOf = ({ port }: { port?: number }) => `https://localhost:${port}/`;
const fingerprintOf = ({ cert }: typeof stubCertificate) => new X509Certificate(cert).fingerprint256;

/** Both certificates end within a day of each other, so a limit this far away is before or after both. */
const daysLeft = Math.round((Date.parse(new X509Certificate(stubCertificate.cert).validTo) - Date.now()) / 86_400_000);
const notReached = daysLeft - 1000;
const reached = (order: number) => daysLeft + 1000 * order;

let server: ContractServer;
let client: Client;
const hook = "http://hook.test/";
const secondHook = "http://second-hook.test/";
const hookStatus = new Map([
    [hook, 200],
    [secondHook, 200],
]);
const notices: Array<string> = [];

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    server.outbound.respond = ({ url, body }) => {
        const status = hookStatus.get(url);
        if (status === undefined) {
            return new Response("", { status: 503 });
        }
        const msg = string(record(JSON.parse(body)).msg);
        if (msg.includes("certificate")) {
            const text = msg.replace(/\d+ days$/, "N days");
            notices.push(url === hook ? text : `second hook: ${text}`);
        }
        return new Response("", { status });
    };
    for (const [index, webhookURL] of [hook, secondHook].entries()) {
        const notification = {
            name: `Hook ${index + 1}`,
            type: "webhook",
            httpMethod: "post",
            webhookContentType: "json",
            webhookURL,
        };
        expect(await client.request("addNotification", notification, null)).toMatchObject({ ok: true, id: index + 1 });
    }
});

afterAll(async () => {
    await server?.dispose();
    await Promise.all([site.stop(true), renewedSite.stop(true), chainSite.stop(true)]);
});

const beats = (id: number) => server.query("SELECT id FROM heartbeat WHERE monitor_id = ?", id).length;

/** A check stores its beat last, after the certificate and the notices. */
async function afterCheck<T>(id: number, before: number, start: Promise<T>) {
    const reply = await start;
    await until(() => beats(id) > before, "the check stored no beat");
    return reply;
}

async function add(values: Fields = {}) {
    const payload = monitorPayload({
        name: "Shop",
        url: addressOf(site),
        interval: 3600,
        expiryNotification: true,
        notificationIDList: { 1: true },
        ...values,
    });
    const id = number(record(await client.request("add", payload)).monitorID);
    await until(() => beats(id) > 0, "the first check stored no beat");
    return id;
}

/** Checks the monitor once more, and returns the notices of this check. */
async function check(id: number) {
    notices.length = 0;
    expect(await client.request("pauseMonitor", id)).toMatchObject({ ok: true });
    expect(await afterCheck(id, beats(id), client.request("resumeMonitor", id))).toMatchObject({ ok: true });
    return [...notices];
}

/** Moves the limits instead of the clock. */
async function setLimits(...tlsExpiryNotifyDays: Array<number>) {
    expect(await client.request("setSettings", { tlsExpiryNotifyDays }, "")).toMatchObject({ ok: true });
}

const history = (id: number) =>
    server.query("SELECT type, days FROM notification_sent_history WHERE monitor_id = ? ORDER BY id", id);
const sentAt = (...days: Array<number>) => days.map((day) => ({ type: "certificate", days: day }));

/** The fingerprint of the only certificate that is stored for the monitor. */
function storedCertificate(id: number) {
    const rows = server.query("SELECT info_json FROM monitor_tls_info WHERE monitor_id = ?", id);
    expect(rows).toHaveLength(1);
    const { certInfo } = record(JSON.parse(string(rows[0]?.info_json)));
    return record(certInfo).fingerprint256;
}

const notice = (address: string, name = "contract-stub.test") =>
    `[Shop][${address}] self-signed certificate ${name} will expire in N days`;

test("a certificate is announced once, and again only for a tighter limit", async () => {
    await setLimits(notReached);
    const id = await add();
    expect([notices, history(id)]).toEqual([[], []]);

    await setLimits(reached(2), reached(3));
    expect(await check(id)).toEqual([notice(addressOf(site))]);
    expect(history(id)).toEqual(sentAt(reached(2)));
    expect(await check(id)).toEqual([]);

    await setLimits(reached(1), reached(2), reached(3));
    expect(await check(id)).toEqual([notice(addressOf(site))]);
    expect(await check(id)).toEqual([]);
    expect(history(id)).toEqual(sentAt(reached(2), reached(1)));
});

test("a notice that no provider delivered is sent again by the next check", async () => {
    await setLimits(notReached);
    const id = await add();
    await setLimits(reached(1));
    hookStatus.set(hook, 500);
    expect(await check(id)).toEqual([notice(addressOf(site))]);
    expect(history(id)).toEqual([]);
    hookStatus.set(hook, 200);
    expect(await check(id)).toEqual([notice(addressOf(site))]);
    expect(history(id)).toEqual(sentAt(reached(1)));
});

test("every notification of the monitor gets the notice, and one delivery is enough", async () => {
    await setLimits(notReached);
    const id = await add({ notificationIDList: { 1: true, 2: true } });
    const both = [notice(addressOf(site)), `second hook: ${notice(addressOf(site))}`];

    await setLimits(reached(2));
    expect((await check(id)).sort()).toEqual(both);

    await setLimits(reached(1));
    hookStatus.set(hook, 500);
    expect((await check(id)).sort()).toEqual(both);
    hookStatus.set(hook, 200);
    expect(await check(id)).toEqual([]);
    expect(history(id)).toEqual(sentAt(reached(2), reached(1)));
});

test("an issuer that ends before the certificate of the site is announced", async () => {
    const issuerDaysLeft = daysLeft - 50 * 365;
    await setLimits(issuerDaysLeft - 1000);
    notices.length = 0;
    const id = await add({ url: addressOf(chainSite) });
    expect([notices, history(id)]).toEqual([[], []]);

    await setLimits(issuerDaysLeft + 1000);
    expect(await check(id)).toEqual([
        `[Shop][${addressOf(chainSite)}] root CA certificate chain-issuer.test will expire in N days`,
    ]);
    expect(history(id)).toEqual(sentAt(issuerDaysLeft + 1000));
});

test("a new certificate replaces the stored one and is announced again", async () => {
    await setLimits(reached(1));
    const id = await add();
    const other = await add();
    const domainNotice = { type: "domain:shop.test:1", days: 7 };
    server.execute(
        "INSERT INTO notification_sent_history (type, monitor_id, days) VALUES (?, ?, 7)",
        domainNotice.type,
        id
    );
    expect(storedCertificate(id)).toBe(fingerprintOf(stubCertificate));

    notices.length = 0;
    const mark = client.mark();
    const edit = client.request("editMonitor", { id, url: addressOf(renewedSite) });
    expect(await afterCheck(id, beats(id), edit)).toMatchObject({ ok: true });
    expect(notices).toEqual([notice(addressOf(renewedSite), "address-stub.test")]);
    expect(storedCertificate(id)).toBe(fingerprintOf(renewedCertificate));
    const [, sent] = await client.next(mark, "certInfo", ([monitorID]) => monitorID === id);
    expect(sent).toBe(server.row("SELECT info_json FROM monitor_tls_info WHERE monitor_id = ?", id)?.info_json);

    expect(history(id)).toEqual([domainNotice, ...sentAt(reached(1))]);
    expect(history(other)).toEqual(sentAt(reached(1)));
    expect(storedCertificate(other)).toBe(fingerprintOf(stubCertificate));
});

test("a stored certificate that cannot be read is replaced, and its notices still count", async () => {
    await setLimits(reached(1));
    const id = await add();
    for (const unreadable of ["not JSON", "null", "{}"]) {
        server.execute("UPDATE monitor_tls_info SET info_json = ? WHERE monitor_id = ?", unreadable, id);
        expect([unreadable, await check(id)]).toEqual([unreadable, []]);
        expect(storedCertificate(id)).toBe(fingerprintOf(stubCertificate));
    }
    expect(history(id)).toEqual(sentAt(reached(1)));
});

test.each([
    ["ignores certificate errors", { ignoreTls: true }],
    ["has no notification", { notificationIDList: {} }],
])("a monitor that %s stores the certificate without a notice", async (_title, values) => {
    await setLimits(reached(1));
    notices.length = 0;
    const id = await add(values);
    expect(storedCertificate(id)).toBe(fingerprintOf(stubCertificate));
    expect([notices, history(id)]).toEqual([[], []]);
});

test("a monitor that has the notices off does not read the certificate", async () => {
    await setLimits(reached(1));
    notices.length = 0;
    const id = await add({ expiryNotification: false });
    expect(server.query("SELECT id FROM monitor_tls_info WHERE monitor_id = ?", id)).toEqual([]);
    expect([notices, history(id)]).toEqual([[], []]);
});
