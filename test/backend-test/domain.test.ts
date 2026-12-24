// @ts-nocheck
import { describe, test, expect, beforeAll, afterAll, afterEach, beforeEach, setSystemTime, spyOn } from "bun:test";
import DomainExpiry from "@/server/domain-expiry";
import { log } from "@/server/logger";
import startMockWebhook from "./notification-providers/mock-webhook";
import { testRegistry } from "@/../test/notification-registry";
import TestDB from "../mock-testdb";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import dayjs from "dayjs";
import dayjsPlugin_10 from "dayjs/plugin/utc";
import rdapDnsFixture from "@/server/assets/rdap-dns.json" with { type: "json" };

process.env.IGLO_MONITOR_HIDE_LOG = ["info_db", "info_server"].join(",");

dayjs.extend(dayjsPlugin_10);

const testDb = new TestDB();
const settings = makeSettings(testDb.store);
const domainExpiryRuns = { lookups: new Map(), nextAttempts: new Map() };
const providerRegistry = testRegistry();
const runtime = makeRepositories(testDb.store);
const server = { runtime, settings, notificationProviderRegistry: providerRegistry, domainExpiryRuns };

/** A restarted server keeps the database, but not the state of its runs. */
function forgetRuns() {
    domainExpiryRuns.lookups.clear();
    domainExpiryRuns.nextAttempts.clear();
}

/** The expiration dates that the stubbed RDAP servers know. Any other domain answers with status 429. */
const registrations = new Map();
const lookups = [];
const realFetch = globalThis.fetch;
let fetchSpy;

const inDays = (days) => Date.now() + (days + 0.5) * 86_400_000;
const daysAhead = (days) => new Date(inDays(days)).toISOString();
const stored = (date) => testDb.store.isoDateTimeMillis(date);
const history = () => testDb.store.getAll("SELECT type, monitor_id, days FROM notification_sent_history ORDER BY id");

/** Waits until the history has `count` alerts, and returns their types. */
const recordedTypes = async (count) => {
    const end = performance.now() + 2000;
    while ((await history()).length < count && performance.now() < end) {
        await Bun.sleep(5);
    }
    return (await history()).map(({ type }) => type);
};

async function answerFromRecords(input, init) {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "127.0.0.1") {
        return realFetch(input, init);
    }
    if (url.href === "https://data.iana.org/rdap/dns.json") {
        return Response.json(rdapDnsFixture);
    }
    const [, domain] = url.pathname.match(/\/domain\/([^/]+)$/) ?? [];
    if (!domain) {
        throw new Error(`Unexpected request to ${url.href}`);
    }
    lookups.push(domain);
    const eventDate = registrations.get(domain);
    if (typeof eventDate === "object") {
        return Response.json(eventDate);
    }
    return eventDate
        ? Response.json({
              events: [
                  { eventAction: "registration", eventDate: "2015-05-26T15:29:31Z" },
                  { eventAction: "expiration", eventDate },
              ],
          })
        : new Response("", { status: 429 });
}

describe("Domain Expiry", () => {
    const monHttpCom = {
        type: "http",
        url: "https://www.google.com",
        domainExpiryNotification: true,
    };

    beforeAll(async () => {
        fetchSpy = spyOn(globalThis, "fetch").mockImplementation(answerFromRecords);
        await testDb.create();
    });

    beforeEach(() => {
        lookups.length = 0;
        registrations.clear();
        registrations.set("google.com", "2028-09-14T04:00:00Z");
    });

    afterAll(async () => {
        await settings.dispose();
        await testDb.destroy();
        fetchSpy.mockRestore();
    });

    test("imports directly in a fresh process without an import cycle", async () => {
        const child = Bun.spawn(
            [process.execPath, "-e", 'await import("@/server/domain-expiry"); process.stdout.write("ok")'],
            { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" }
        );
        const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
        ]);

        expect(exitCode, stderr).toBe(0);
        expect(stdout).toBe("ok");
    });

    test("checkExpiry() returns the date of a .wiki domain with no A record", async () => {
        registrations.set("google.wiki", "2027-11-26T23:59:59Z");
        expect(await DomainExpiry.checkExpiry("google.wiki", server)).toBe("2027-11-26 23:59:59.000");
        expect(lookups).toEqual(["google.wiki"]);
    });

    describe("checkSupport()", () => {
        test("allows and correctly parses http monitor with valid domain", async () => {
            const supportInfo = await DomainExpiry.checkSupport(monHttpCom, settings);
            let expected = {
                domain: "google.com",
                tld: "com",
            };
            expect(supportInfo).toEqual(expected);
        });

        describe("Target Validation", () => {
            test("throws error for empty string target", async () => {
                const monitor = {
                    type: "http",
                    url: "",
                    domainExpiryNotification: true,
                };
                try {
                    await DomainExpiry.checkSupport(monitor, settings);
                    expect.unreachable();
                } catch (error) {
                    expect(error.constructor.name).toBe("TranslatableError");
                    expect(error.message).toBe("domain_expiry_unsupported_missing_target");
                }
            });

            test("throws error for undefined target", async () => {
                const monitor = {
                    type: "http",
                    domainExpiryNotification: true,
                };
                try {
                    await DomainExpiry.checkSupport(monitor, settings);
                    expect.unreachable();
                } catch (error) {
                    expect(error.constructor.name).toBe("TranslatableError");
                    expect(error.message).toBe("domain_expiry_unsupported_missing_target");
                }
            });

            test("throws error for null target", async () => {
                const monitor = {
                    type: "http",
                    url: null,
                    domainExpiryNotification: true,
                };
                try {
                    await DomainExpiry.checkSupport(monitor, settings);
                    expect.unreachable();
                } catch (error) {
                    expect(error.constructor.name).toBe("TranslatableError");
                    expect(error.message).toBe("domain_expiry_unsupported_missing_target");
                }
            });
        });

        describe("Domain Parsing", () => {
            test("throws error for non-ICANN TLD (e.g. .local)", async () => {
                const monitor = {
                    type: "http",
                    url: "https://example.local",
                    domainExpiryNotification: true,
                };
                try {
                    await DomainExpiry.checkSupport(monitor, settings);
                    expect.unreachable();
                } catch (error) {
                    expect(error.constructor.name).toBe("TranslatableError");
                    expect(error.message).toBe("domain_expiry_unsupported_is_icann");
                }
            });
        });

        describe("Edge Cases & RDAP Support", () => {
            test("handles subdomain correctly", async () => {
                const monitor = {
                    type: "http",
                    url: "https://api.staging.example.com/v1/users",
                    domainExpiryNotification: true,
                };
                const supportInfo = await DomainExpiry.checkSupport(monitor, settings);
                expect(supportInfo.domain).toBe("example.com");
                expect(supportInfo.tld).toBe("com");
            });

            test("supports multi-level public suffix via RDAP fallback (e.g. com.br)", async () => {
                const monitor = {
                    type: "http",
                    url: "https://record.com.br",
                    domainExpiryNotification: true,
                };
                const supportInfo = await DomainExpiry.checkSupport(monitor, settings);
                expect(supportInfo.domain).toBe("record.com.br");
                expect(supportInfo.tld).toBe("br");
            });

            test("handles complex subdomain correctly", async () => {
                const monitor = {
                    type: "http",
                    url: "https://mail.subdomain.example.org",
                    domainExpiryNotification: true,
                };
                const supportInfo = await DomainExpiry.checkSupport(monitor, settings);
                expect(supportInfo.domain).toBe("example.org");
                expect(supportInfo.tld).toBe("org");
            });

            test("handles URL with port correctly", async () => {
                const monitor = {
                    type: "http",
                    url: "https://example.com:8080/api",
                    domainExpiryNotification: true,
                };
                const supportInfo = await DomainExpiry.checkSupport(monitor, settings);
                expect(supportInfo.domain).toBe("example.com");
                expect(supportInfo.tld).toBe("com");
            });

            test("handles URL with query parameters correctly", async () => {
                const monitor = {
                    type: "http",
                    url: "https://example.com/search?q=test&page=1",
                    domainExpiryNotification: true,
                };
                const supportInfo = await DomainExpiry.checkSupport(monitor, settings);
                expect(supportInfo.domain).toBe("example.com");
                expect(supportInfo.tld).toBe("com");
            });
        });
    });

    test("checkExpiry() caches expiration date in database", async () => {
        const before = Date.now();
        await DomainExpiry.checkExpiry("google.com", server);
        const row = await testDb.store.getRow("SELECT * FROM domain_expiry WHERE domain = ?", ["google.com"]);
        expect(row.expiry).toBe("2028-09-14 04:00:00.000");
        expect(dayjs.utc(row.last_check).valueOf()).toBeGreaterThanOrEqual(before);
    });

    test("sendNotifications() triggers notification for expiring domain", async () => {
        const manyDays = 3650;
        await settings.set("domainExpiryNotifyDays", [manyDays], "general");
        const hook = startMockWebhook();
        try {
            const notif = testDb.store.hydrateModel("notification", {
                config: JSON.stringify({
                    type: "webhook",
                    httpMethod: "post",
                    webhookContentType: "json",
                    webhookURL: hook.url,
                }),
                active: 1,
                user_id: 1,
                name: "Testhook",
            });
            await DomainExpiry.sendNotifications(server, "google.com", [notif], 1);
            expect(hook.requests).toEqual([
                {
                    method: "POST",
                    path: "/capture",
                    body: expect.objectContaining({ msg: expect.stringMatching(/will expire in/) }),
                },
            ]);
        } finally {
            await hook.stop();
        }
    });

    test.each([
        ["no row", undefined],
        ["no date", null],
        ["a text that is not a date", "Invalid Date"],
        ["the number 0", 0],
        ["a number that is too large for a date", 9e15],
    ])("sendNotifications() sends nothing for a domain with %s", async (_name, expiry) => {
        if (expiry !== undefined) {
            await testDb.store.exec("INSERT INTO domain_expiry (domain, expiry) VALUES ('unknown.com', ?)", [expiry]);
        }
        const hook = startMockWebhook();
        try {
            const config = JSON.stringify({
                type: "webhook",
                httpMethod: "post",
                webhookContentType: "json",
                webhookURL: hook.url,
            });
            await DomainExpiry.sendNotifications(server, "unknown.com", [{ id: 1, name: "Hook", config }], 1);
            expect(hook.requests).toEqual([]);
            expect(await DomainExpiry.findExpiry("unknown.com", runtime)).toBeNull();
        } finally {
            await hook.stop();
            await testDb.store.exec("DELETE FROM domain_expiry WHERE domain = 'unknown.com'");
        }
    });

    describe("over several checks", () => {
        const domain = "several-checks.com";
        const row = () => testDb.store.getRow("SELECT * FROM domain_expiry WHERE domain = ?", [domain]);
        const first = { id: 1, name: "First", config: '{"to":"first"}' };
        const second = { id: 2, name: "Second", config: '{"to":"second"}' };
        const notifications = [first];
        let recipients;
        let alerts;
        let send;
        const registry = {
            get: async () => ({
                send: async ({ to }, msg) => {
                    recipients.push(to);
                    alerts.push(Number(msg.match(/expire in (-?\d+) days/)[1]));
                    await send(to);
                },
            }),
        };

        /** What every heartbeat of a monitor does. */
        async function check(list = notifications, monitorID = 1) {
            if (await DomainExpiry.checkExpiry(domain, server)) {
                await DomainExpiry.sendNotifications(
                    { ...server, notificationProviderRegistry: registry },
                    domain,
                    list,
                    monitorID
                );
            }
        }

        const record = (days) =>
            testDb.store.exec(
                "INSERT INTO notification_sent_history (type, monitor_id, days) VALUES (?, 1, ?), ('domain:another.com:1', 1, ?)",
                [`domain:${domain}:1`, days, days]
            );

        async function store({ expiry, last_check = stored() }) {
            await testDb.store.exec("DELETE FROM domain_expiry WHERE domain = ?", [domain]);
            await testDb.store.exec("INSERT INTO domain_expiry (domain, expiry, last_check) VALUES (?, ?, ?)", [
                domain,
                expiry,
                last_check,
            ]);
        }

        test("a config that is not JSON does not reach the log", async () => {
            await store({ expiry: stored(Date.now() + 5 * 86_400_000) });
            const logged = spyOn(log, "error").mockImplementation(() => {});
            try {
                await check([{ id: 1, name: "First", config: "walrus99 quokka" }]);
                expect(logged).toHaveBeenCalledTimes(1);
                expect(Bun.inspect(logged.mock.calls)).toContain("First");
                expect(Bun.inspect(logged.mock.calls)).not.toMatch(/walrus99|quokka/);
            } finally {
                logged.mockRestore();
            }
            expect(recipients).toEqual([]);
        });

        const dayPasses = () =>
            testDb.store.exec("UPDATE domain_expiry SET last_check = ? WHERE domain = ?", [
                stored(Date.now() - 25 * 3_600_000),
                domain,
            ]);

        beforeEach(async () => {
            alerts = [];
            recipients = [];
            domainExpiryRuns.nextAttempts.clear();
            await testDb.store.exec("DELETE FROM notification_sent_history");
            send = async () => {};
            await settings.set("domainExpiryNotifyDays", [7, 14, 21], "general");
            await testDb.store.exec("DELETE FROM domain_expiry WHERE domain = ?", [domain]);
        });

        afterEach(() => setSystemTime());

        test("looks the domain up once a day", async () => {
            registrations.set(domain, daysAhead(100));
            await check();
            await check();
            expect(lookups).toEqual([domain]);
            await dayPasses();
            await check();
            await check();
            expect(lookups).toEqual([domain, domain]);
            expect(alerts).toEqual([]);
        });

        test("alerts once per threshold, and again after a renewal", async () => {
            for (const days of [22, 21, 20, 14, 8, 7, 0, -1, 300, 21]) {
                registrations.set(domain, daysAhead(days));
                await store({ ...(await row()), expiry: (await row())?.expiry ?? null, last_check: null });
                await check();
                await check();
            }
            expect(alerts).toEqual([21, 14, 7, 21]);
        });

        test("alerts at the only threshold again after a renewal to a date just before it", async () => {
            await settings.set("domainExpiryNotifyDays", [7], "general");
            for (const days of [6, 10, 7]) {
                registrations.set(domain, daysAhead(days));
                await dayPasses();
                await check();
                await check();
            }
            expect(alerts).toEqual([6, 7]);
        });

        test("does not repeat an alert when the date is corrected by up to a day", async () => {
            const start = Date.now() + 7.5 * 86_400_000;
            for (const correction of [0, 1000, 14 * 3_600_000, 24 * 3_600_000, 1000]) {
                registrations.set(domain, new Date(start + correction).toISOString());
                await dayPasses();
                await check();
            }
            expect(alerts).toEqual([7]);
        });

        test("alerts for a renewed domain that was not checked until close to its new date", async () => {
            registrations.set(domain, daysAhead(5));
            await store({ expiry: stored(daysAhead(-360)), last_check: null });
            await record(7);
            await check();
            await check();
            expect(alerts).toEqual([5]);
            expect((await history()).map(({ type }) => type)).toEqual(["domain:another.com:1", `domain:${domain}:1`]);
        });

        test("alerts once when monitors of one domain are checked at the same time", async () => {
            registrations.set(domain, daysAhead(5));
            const errors = spyOn(log, "error");
            try {
                await Promise.all([check([first], 1), check([first], 2), check([first], 3)]);
                await check([first], 2);
                expect(errors).not.toHaveBeenCalled();
            } finally {
                errors.mockRestore();
            }
            expect([lookups, alerts]).toEqual([[domain], [5]]);
            expect(await history()).toHaveLength(1);
        });

        test("keeps an alert recorded that is sent during a lookup", async () => {
            const expiry = daysAhead(5);
            registrations.set(domain, expiry);
            await store({ expiry: stored(expiry), last_check: null });
            const lookup = DomainExpiry.checkExpiry(domain, server);
            await DomainExpiry.sendNotifications(
                { ...server, notificationProviderRegistry: registry },
                domain,
                notifications,
                1
            );
            await lookup;
            await check();
            expect(alerts).toEqual([5]);
        });

        test("keeps the stored date when a lookup fails, still alerts, and waits a day to retry", async () => {
            const expiry = stored(daysAhead(5));
            await store({ expiry, last_check: null });
            await check();
            await check();
            expect([lookups, alerts]).toEqual([[domain], [5]]);
            expect(await row()).toMatchObject({ expiry });
        });

        test("sends nothing for a month and day that do not exist", async () => {
            await store({ expiry: "2000-13-40 00:00:00.000" });
            await check();
            expect(alerts).toEqual([]);
            expect(await history()).toEqual([]);
        });

        describe("with dates stored as numbers", () => {
            test("looks the domain up once a day and alerts", async () => {
                const expiry = inDays(5);
                await store({ expiry, last_check: Date.now() - 3_600_000 });
                expect(await DomainExpiry.checkExpiry(domain, server)).toBe(expiry);
                await check();
                await check();
                expect([lookups, alerts]).toEqual([[], [5]]);
                expect(await history()).toHaveLength(1);
                expect(await DomainExpiry.findExpiry(domain, runtime)).toEqual({ expiry, daysRemaining: 5 });
                await store({ expiry, last_check: Date.now() - 25 * 3_600_000 });
                await check();
                expect(lookups).toEqual([domain]);
            });

            test("keeps the date when a lookup fails", async () => {
                const expiry = inDays(5);
                await store({ expiry, last_check: null });
                await check();
                await check();
                expect([lookups, alerts]).toEqual([[domain], [5]]);
                expect(await row()).toMatchObject({ expiry });
            });

            test("does not repeat an alert when the date is unchanged, but after a renewal", async () => {
                const expiry = inDays(5);
                registrations.set(domain, new Date(expiry).toISOString());
                await store({ expiry, last_check: null });
                await record(7);
                await check();
                expect([lookups, alerts]).toEqual([[domain], []]);
                expect(await history()).toHaveLength(2);
                expect(await row()).toMatchObject({ expiry: stored(expiry) });

                await store({ expiry: inDays(-360), last_check: null });
                await check();
                expect(alerts).toEqual([5]);
            });
        });

        test("waits a day to retry when no date is known", async () => {
            await check();
            await check();
            expect(lookups).toEqual([domain]);
            expect(await row()).toMatchObject({ expiry: null });
            registrations.set(domain, daysAhead(5));
            await dayPasses();
            await check();
            expect(alerts).toEqual([5]);
        });

        test.each([
            ["an invalid date", { events: [{ eventAction: "expiration", eventDate: "soon" }] }],
            ["no date", { events: [null, { eventAction: "expiration" }] }],
            ["events that are no list", { events: {} }],
            ["no object", null],
        ])("waits a day to retry when the RDAP server answers with %s", async (_, answer) => {
            registrations.set(domain, answer);
            await check();
            await check();
            expect(lookups).toEqual([domain]);
            expect(await row()).toMatchObject({ expiry: null });
        });

        test("alerts each notification once when monitors of one domain use different ones", async () => {
            registrations.set(domain, daysAhead(5));
            await check([first], 1);
            await check([first, second], 2);
            await check([first], 1);
            await check([second], 2);
            expect([lookups, recipients]).toEqual([[domain], ["first", "second"]]);
            expect(await history()).toEqual([
                { type: `domain:${domain}:1`, monitor_id: 1, days: 7 },
                { type: `domain:${domain}:2`, monitor_id: 2, days: 7 },
            ]);
        });

        test("alerts different notifications when their monitors are checked at the same time", async () => {
            registrations.set(domain, daysAhead(5));
            await Promise.all([check([first], 1), check([second], 2), check([first, second], 3)]);
            expect(recipients.toSorted()).toEqual(["first", "second"]);
        });

        test("does not let a notification that hangs delay the others or block its own next attempt", async () => {
            registrations.set(domain, daysAhead(5));
            const answers = [];
            send = async (to) => {
                if (to === "first") {
                    const answer = Promise.withResolvers();
                    answers.push(answer);
                    await answer.promise;
                }
            };
            const checks = [check([first], 1)];
            await check([second], 2);
            expect(await recordedTypes(1)).toEqual([`domain:${domain}:2`]);
            await check([first, second]);
            expect(recipients).toEqual(["first", "second"]);

            const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
            const errors = spyOn(log, "error");
            try {
                checks.push(check([first, second]));
                while (answers.length < 2) {
                    await Bun.sleep(5);
                }
                for (const { resolve } of answers) {
                    resolve();
                }
                await Promise.all(checks);
                expect(errors).not.toHaveBeenCalled();
            } finally {
                clock.mockRestore();
                errors.mockRestore();
            }
            expect(recipients).toEqual(["first", "second", "first"]);
            expect(await recordedTypes(2)).toEqual([`domain:${domain}:2`, `domain:${domain}:1`]);
        });

        /** Starts an alert at 3 days, changes the date while it is being delivered, and ends the delivery. */
        async function changeDateDuringDelivery(newDate) {
            const start = daysAhead(3);
            registrations.set(domain, start);
            const delivery = Promise.withResolvers();
            const started = Promise.withResolvers();
            send = async () => {
                started.resolve();
                await delivery.promise;
            };
            const slow = check();
            await started.promise;
            registrations.set(domain, newDate(start));
            await dayPasses();
            await check();
            expect(alerts).toEqual([3]);
            delivery.resolve();
            await slow;
            send = async () => {};
        }

        test("alerts again when the domain is renewed during a slow delivery", async () => {
            await changeDateDuringDelivery(() => daysAhead(6));
            expect(await history()).toEqual([]);
            await check();
            await dayPasses();
            await check();
            expect(alerts).toEqual([3, 6]);
            expect(await history()).toEqual([{ type: `domain:${domain}:1`, monitor_id: 1, days: 7 }]);
        });

        test("does not start a third delivery when the first ends during the second, after a renewal", async () => {
            const start = Date.now();
            registrations.set(domain, daysAhead(3));
            const deliveries = [];
            send = async () => {
                const delivery = Promise.withResolvers();
                deliveries.push(delivery);
                await delivery.promise;
            };
            const started = async (count) => {
                while (deliveries.length < count) {
                    await Bun.sleep(1);
                }
            };
            const first = check();
            await started(1);
            registrations.set(domain, daysAhead(6));
            await dayPasses();
            setSystemTime(start + 61 * 60_000);
            const second = check();
            await started(2);
            deliveries[0].resolve();
            await first;
            const third = check();
            await Bun.sleep(20);
            for (const { resolve } of deliveries) {
                resolve();
            }
            await Promise.all([second, third]);
            expect(alerts).toEqual([3, 6]);
        });

        test("records a slow delivery when the date is only corrected", async () => {
            await changeDateDuringDelivery((date) => new Date(Date.parse(date) + 3_600_000).toISOString());
            expect(await history()).toEqual([{ type: `domain:${domain}:1`, monitor_id: 1, days: 7 }]);
            await check();
            expect(alerts).toEqual([3]);
        });

        test("forgets alerts and stores the new date together", async () => {
            registrations.set(domain, daysAhead(3));
            await check();
            registrations.set(domain, daysAhead(6));
            await dayPasses();
            await testDb.store.exec(
                "CREATE TRIGGER refuse_date BEFORE UPDATE OF expiry ON domain_expiry BEGIN SELECT RAISE(ABORT, 'refused'); END"
            );
            try {
                const failure = await DomainExpiry.checkExpiry(domain, server).catch(String);
                expect(failure).toContain("refused");
            } finally {
                await testDb.store.exec("DROP TRIGGER refuse_date");
            }
            expect(await history()).toHaveLength(1);
            await check();
            expect(alerts).toEqual([3, 6]);
        });

        test("treats every spelling of a domain as one", async () => {
            registrations.set("xn--mnchen-3ya.com", daysAhead(5));
            const messages = [];
            const collecting = { get: async () => ({ send: async (_, msg) => messages.push(msg) }) };
            const hosts = [
                "münchen.com",
                "www.MÜNCHEN.com",
                "xn--mnchen-3ya.com",
                "XN--MNCHEN-3YA.COM.",
                "mu\u0308nchen.com",
            ];
            for (const [index, hostname] of hosts.entries()) {
                const supported = await DomainExpiry.checkSupport({ type: "ping", hostname }, settings);
                expect(supported).toEqual({ domain: "xn--mnchen-3ya.com", tld: "com" });
                await DomainExpiry.checkExpiry(supported.domain, server);
                await DomainExpiry.sendNotifications(
                    { ...server, notificationProviderRegistry: collecting },
                    supported.domain,
                    [first],
                    index
                );
            }
            expect(lookups).toEqual(["xn--mnchen-3ya.com"]);
            expect(messages).toEqual(["Domain name münchen.com will expire in 5 days"]);
        });

        test("shares the history with certificate alerts without touching them", async () => {
            const monitor = testDb.store.hydrateModel("monitor", { id: 1, name: "Site", url: "https://site.test" });
            const certificateAlert = async () => {
                await monitor.sendCertNotificationByTargetDays(
                    "site.test",
                    "server",
                    5,
                    7,
                    [first],
                    certificates,
                    testDb.store
                );
            };
            let certificateAlerts = 0;
            const certificates = { get: async () => ({ send: async () => certificateAlerts++ }) };
            const domainRow = { type: `domain:${domain}:1`, monitor_id: 1, days: 7 };
            const certificateRow = { type: "certificate", monitor_id: 1, days: 7 };

            registrations.set(domain, daysAhead(5));
            await check([first], 1);
            await certificateAlert();
            await certificateAlert();
            expect(certificateAlerts).toBe(1);
            expect(await history()).toEqual([domainRow, certificateRow]);

            registrations.set(domain, daysAhead(300));
            await dayPasses();
            await check([first], 1);
            expect(await history()).toEqual([certificateRow]);

            registrations.set(domain, daysAhead(5));
            await dayPasses();
            await check([first], 1);
            await testDb.store.exec("PRAGMA foreign_keys = OFF");
            try {
                await monitor.updateTlsInfo({ certInfo: { fingerprint256: "old" } }, testDb.store);
                await monitor.updateTlsInfo({ certInfo: { fingerprint256: "new" } }, testDb.store);
            } finally {
                await testDb.store.exec("PRAGMA foreign_keys = ON");
            }
            expect(await history()).toEqual([domainRow]);
        });

        test("tries a refused alert again after an hour, without repeating the accepted one", async () => {
            registrations.set(domain, daysAhead(5));
            send = async (to) => {
                if (to === "first") {
                    throw new Error("refused");
                }
            };
            await check([first, second]);
            await check([first, second]);
            expect(recipients).toEqual(["first", "second"]);
            const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
            try {
                await check([first, second]);
                expect(recipients).toEqual(["first", "second", "first"]);
                send = async () => {};
                clock.mockReturnValue(Date.now() + 61 * 60_000);
                await check([first, second]);
                await check([first, second]);
            } finally {
                clock.mockRestore();
            }
            expect(recipients).toEqual(["first", "second", "first", "first"]);
        });

        describe("on a row of an earlier version", () => {
            const last_check = "2026-01-01 00:00:00.000";

            test("sends one alert when none was recorded", async () => {
                registrations.set(domain, daysAhead(5));
                await store({ expiry: stored(registrations.get(domain)), last_check });
                await check();
                await check();
                expect([lookups, alerts]).toEqual([[domain], [5]]);
            });

            test("forgets an alert for clearly fewer days than remain", async () => {
                registrations.set(domain, daysAhead(20));
                await store({ expiry: stored(registrations.get(domain)), last_check });
                await record(7);
                await check();
                await check();
                expect(alerts).toEqual([20]);
                registrations.set(domain, daysAhead(7));
                await dayPasses();
                await check();
                await check();
                expect(alerts).toEqual([20, 7]);
            });

            test("sends the alert again when an invalid date may hide a renewal", async () => {
                registrations.set(domain, daysAhead(5));
                await store({ expiry: "Invalid Date" });
                await record(7);
                await check();
                await check();
                expect(alerts).toEqual([5]);
            });

            test("recovers from an invalid date and an old check, and alerts from then on", async () => {
                await settings.set("domainExpiryNotifyDays", [21, 14, 7], "general");
                const start = Date.now();
                registrations.set(domain, daysAhead(22));
                await store({ expiry: "Invalid Date", last_check });
                await check();
                expect(await row()).toMatchObject({ expiry: stored(registrations.get(domain)) });
                expect([lookups, alerts]).toEqual([[domain], []]);
                for (const day of [1, 8, 15]) {
                    setSystemTime(start + day * 86_400_000 + 60_000);
                    await check();
                    await check();
                }
                expect(alerts).toEqual([21, 14, 7]);
            });

            test("drops an invalid date when the lookup fails, and retries after a day", async () => {
                const start = Date.now();
                await store({ expiry: "Invalid Date", last_check });
                await check();
                expect(await row()).toMatchObject({
                    expiry: null,
                    last_check: expect.not.stringContaining(last_check),
                });
                setSystemTime(start + 23 * 3_600_000);
                await check();
                expect(lookups).toEqual([domain]);
                registrations.set(domain, new Date(start + 6.5 * 86_400_000).toISOString());
                setSystemTime(start + 25 * 3_600_000);
                await check();
                await check();
                expect([lookups, alerts]).toEqual([[domain, domain], [5]]);
            });

            test("looks up once at the first check and then once a day when the last check never moved", async () => {
                const start = Date.now();
                registrations.set(domain, daysAhead(200));
                await store({ expiry: stored(registrations.get(domain)), last_check });
                const counts = [];
                for (const hours of [0, 1, 23, 25, 26, 48, 50, 51]) {
                    setSystemTime(start + hours * 3_600_000);
                    forgetRuns();
                    await check();
                    counts.push(lookups.length);
                }
                expect(counts).toEqual([1, 1, 1, 2, 2, 2, 3, 3]);
                expect(alerts).toEqual([]);
            });

            test("sends one alert per threshold for two monitors that share a notification, across restarts", async () => {
                await settings.set("domainExpiryNotifyDays", [21, 14, 7], "general");
                const start = Date.now();
                registrations.set(domain, daysAhead(23));
                await store({ expiry: stored(registrations.get(domain)), last_check });
                for (let day = 0; day <= 24; day++) {
                    for (const minute of [0, 1, 2]) {
                        setSystemTime(start + day * 86_400_000 + minute * 60_000);
                        await Promise.all([check([first], 1), check([first], 2)]);
                    }
                    forgetRuns();
                    await check([first], 2);
                    await check([first], 1);
                }
                expect(alerts).toEqual([21, 14, 7]);
                expect(await history()).toHaveLength(3);
            });

            test("replaces an invalid date at once", async () => {
                registrations.set(domain, daysAhead(5));
                await store({ expiry: "Invalid Date" });
                await check();
                await check();
                expect([lookups, alerts]).toEqual([[domain], [5]]);
            });
        });
    });
});
