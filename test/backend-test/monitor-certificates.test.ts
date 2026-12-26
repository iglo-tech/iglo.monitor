import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { certificate, makeCertificates } from "@/../test/certificates";
import { globalpingCheck, globalpingMonitor } from "@/../test/globalping-check";
import type { CertificateMonitor } from "@/server/certificate-observer";
import type { SeenCertificate } from "@/server/services/monitor-certificates";
import { SQLiteStore } from "@/server/sqlite-store";

const monitor: CertificateMonitor = {
    id: 1,
    name: "Shop",
    url: "https://shop.test",
    getIgnoreTls: () => false,
    isEnabledExpiryNotification: () => true,
};

/** Not written in a test, because the log of an error can show the lines around it. */
const notJson = "walrus99 quokka";

let directory: string;
let store: SQLiteStore;
let certificates: ReturnType<typeof makeCertificates>;
let sent: Array<string>;
let logged: Array<string>;
/** Runs before a notice is taken. */
let onDelivery: (to: unknown) => Promise<void>;

const seen = (info: SeenCertificate["info"], values: Partial<CertificateMonitor> = {}) =>
    certificates.observe({ ...monitor, ...values }, info);
const link = async (id: number, config = JSON.stringify({ id })) => {
    await store.exec("INSERT INTO notification (id, name, user_id, config) VALUES (?, ?, 1, ?)", [
        id,
        `n${id}`,
        config,
    ]);
    await store.exec("INSERT INTO monitor_notification (monitor_id, notification_id) VALUES (1, ?)", [id]);
};
const setLimits = (value: string) =>
    store.exec("INSERT INTO setting (key, value, type) VALUES ('tlsExpiryNotifyDays', ?, 'general')", [value]);
const announced = () => store.getCol("SELECT days FROM notification_sent_history WHERE monitor_id = 1 ORDER BY id");
const stored = () => store.getCol("SELECT info_json FROM monitor_tls_info WHERE monitor_id = 1");

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-certificates-"));
    store = new SQLiteStore();
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, 'owner', 1)");
    await store.exec("INSERT INTO monitor (id, name, type, user_id) VALUES (1, 'Shop', 'http', 1)");
    sent = [];
    logged = [];
    onDelivery = async () => {};
    certificates = makeCertificates(
        store,
        async (settings, text) => {
            await onDelivery(settings);
            sent.push(text);
        },
        ["ROOT"],
        (...parts) => logged.push(Bun.inspect(parts))
    );
});

afterEach(async () => {
    await certificates.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

test("a certificate that reaches several limits is announced once, for the tightest one that comes first", async () => {
    await link(1);
    await seen({ certInfo: certificate() });
    await seen({ certInfo: certificate() });
    expect(sent).toEqual(["[Shop][https://shop.test] server certificate shop.test will expire in 5 days"]);
    expect(await announced()).toEqual([7]);
    // The default limits are stored with the first use.
    expect(await store.getCol("SELECT value FROM setting WHERE key = 'tlsExpiryNotifyDays'")).toEqual(["[7,14,21]"]);
});

test("a certificate is announced on the day of the limit, not before", async () => {
    await setLimits("[7]");
    await link(1);
    await seen({ certInfo: certificate({ daysRemaining: 8 }) });
    expect(sent).toEqual([]);
    await seen({ certInfo: certificate({ daysRemaining: 7 }) });
    expect(sent).toHaveLength(1);
});

test("limits that are not numbers are left out", async () => {
    await setLimits('["x","10"]');
    await link(1);
    await seen({ certInfo: certificate({ daysRemaining: 9 }) });
    expect(await announced()).toEqual([10]);
});

test("the issuers are checked up to a known root", async () => {
    await setLimits("[7]");
    await link(1);
    const old = certificate({ subject: { CN: "too far" }, certType: "root CA", fingerprint256: "CC" });
    const root = certificate({ subject: { CN: "root" }, fingerprint256: "ROOT", issuerCertificate: old });
    const issuer = certificate({
        subject: { CN: "issuer" },
        certType: "intermediate CA",
        fingerprint256: "BB",
        issuerCertificate: root,
    });
    await seen({ certInfo: certificate({ daysRemaining: 90, issuerCertificate: issuer }) });
    expect(sent).toEqual(["[Shop][https://shop.test] intermediate CA certificate issuer will expire in 5 days"]);
});

test("a known root that expires soon sends no notice", async () => {
    await setLimits("[7]");
    await link(1);
    const root = certificate({ subject: { CN: "root" }, fingerprint256: "ROOT", daysRemaining: 1 });
    await seen({ certInfo: certificate({ daysRemaining: 90, issuerCertificate: root }) });
    expect(sent).toEqual([]);
});

test("a notice that no notification took is due again, and the log does not show its settings", async () => {
    await setLimits("[7]");
    await link(1, notJson);
    await link(2);
    onDelivery = () => Promise.reject(new Error("refused"));
    await seen({ certInfo: certificate() });
    const text = logged.join("\n");
    expect(text).toContain("Cannot send cert notification to n1");
    expect(text).toContain("Cannot send cert notification to n2");
    expect(text).not.toMatch(/walrus99|quokka/);
    expect(await announced()).toEqual([]);

    onDelivery = async () => {};
    await seen({ certInfo: certificate() });
    expect(sent).toHaveLength(1);
    expect(await announced()).toEqual([7]);
});

test("a group that is paused during a notice stops the next one", async () => {
    await store.exec("INSERT INTO monitor (id, name, type, user_id, active) VALUES (2, 'group', 'group', 1, 1)");
    await store.exec("UPDATE monitor SET parent = 2 WHERE id = 1");
    await setLimits("[14,7]");
    await link(1);
    onDelivery = () => store.exec("UPDATE monitor SET active = 0 WHERE id = 2");
    await seen({ certInfo: certificate() });
    expect(sent).toHaveLength(1);
    // The other limit is still due after the group resumes.
    expect(await announced()).toEqual([14]);
});

test("a database error while a notice is handled is logged and does not fail the check", async () => {
    await setLimits("[7]");
    await link(1);
    await store.exec(
        "CREATE TRIGGER refuse BEFORE INSERT ON notification_sent_history BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    );
    await seen({ certInfo: certificate() });
    expect(sent).toHaveLength(1);
    expect(logged.join("\n")).toContain("Cannot send cert notification:");
});

test("a notice without a fingerprint that is already recorded is recorded without an error", async () => {
    await setLimits("[7]");
    await link(1);
    // As if another check recorded the notice while this one was delivering it.
    onDelivery = () =>
        store.exec("INSERT INTO notification_sent_history (type, monitor_id, days) VALUES ('certificate', 1, 7)");
    await seen({ certInfo: certificate({ fingerprint256: "" }) });
    expect(sent).toHaveLength(1);
    expect(logged.join("\n")).not.toContain("Cannot send cert notification");
    expect(await announced()).toEqual([7]);
});

test.each<[string, Partial<CertificateMonitor>]>([
    ["ignores certificate errors", { getIgnoreTls: () => true }],
    ["has the notices off", { isEnabledExpiryNotification: () => false }],
])("a monitor that %s only stores the certificate", async (_title, values) => {
    await link(1);
    const info = { certInfo: certificate() };
    await seen(info, values);
    expect(sent).toEqual([]);
    expect(await stored()).toEqual([JSON.stringify(info)]);
});

test("only another certificate forgets the notices, and only those about certificates", async () => {
    await setLimits("[7]");
    await link(1);
    await store.exec(
        "INSERT INTO notification_sent_history (type, monitor_id, days) VALUES ('domain:shop.test:1', 1, 3)"
    );
    await seen({ certInfo: certificate() });
    await seen({ certInfo: certificate({ daysRemaining: 4 }) });
    expect(sent).toHaveLength(1);
    // Only the last check counts, so after one without a certificate the next certificate is no other one.
    await seen({});
    await seen({ certInfo: certificate({ fingerprint256: "BB" }) });
    expect(sent).toHaveLength(1);
    await seen({ certInfo: certificate({ fingerprint256: "CC" }) });
    expect(sent).toHaveLength(2);
    expect(await announced()).toEqual([3, 7]);
    expect(await stored()).toHaveLength(1);
});

test("a certificate that cannot be stored leaves its notices as they are", async () => {
    await setLimits("[7]");
    await link(1);
    await seen({ certInfo: certificate() });
    await store.exec(
        "CREATE TRIGGER refuse BEFORE UPDATE ON monitor_tls_info BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    );
    expect(await seen({ certInfo: certificate({ fingerprint256: "BB" }) }).then(() => "stored", String)).toContain(
        "refused by the test"
    );
    expect(await announced()).toEqual([7]);
});

/** Lets Globalping see a certificate that ends in so many days. */
const see = async (days: number) => {
    const answers = {
        POST: { id: "m1" },
        GET: {
            id: "m1",
            status: "finished",
            results: [
                {
                    probe: { continent: "EU", country: "PL", city: "Warsaw", asn: 1, network: "test", tags: [] },
                    result: {
                        status: "finished",
                        statusCode: 200,
                        timings: { total: 1 },
                        tls: {
                            authorized: true,
                            expiresAt: new Date(Date.now() + days * 86_400_000).toISOString(),
                            subject: { CN: "shop.test" },
                            issuer: { CN: "issuer" },
                            fingerprint256: "AA",
                        },
                    },
                },
            ],
        },
    };
    const answer = async (input: string | URL | Request) =>
        Response.json(new Request(input).method === "POST" ? answers.POST : answers.GET);
    using _fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(answer, { preconnect: () => {} }));
    await Effect.runPromise(globalpingCheck({ store, certificates })(globalpingMonitor({})));
};

test("a Globalping monitor with a notification stores its certificate and sends the notice (#543)", async () => {
    await setLimits("[7]");
    await link(1);
    await see(90);
    expect(sent).toEqual([]);
    await see(5);
    expect(sent).toEqual([expect.stringContaining("certificate shop.test will expire in 5 days")]);
});
