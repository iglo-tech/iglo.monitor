/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { makeDomains } from "@/../test/domains";
import TestDB from "@/../test/mock-testdb";
import { testRegistry } from "@/../test/notification-registry";
import startMockWebhook from "@/../test/backend-test/notification-providers/mock-webhook";
import { makeRepositories } from "@/../test/repositories";
import rdapDnsFixture from "@/server/assets/rdap-dns.json" with { type: "json" };
import { sendNotification } from "@/server/notification-provider-registry";
import { CertificateRepository } from "@/server/repositories/certificates";
import type { LinkedNotification } from "@/server/repositories/notification-links";

const DAY_MS = 86_400_000;
const testDb = new TestDB();
const runtime = makeRepositories(testDb.store);
const registry = testRegistry();

const certificates = (use: Parameters<typeof CertificateRepository.use<unknown, unknown, never>>[0]) =>
    runtime.runPromise(CertificateRepository.use(use));

/** The expiration dates that the stubbed RDAP servers know, or their whole answer. Any other domain gets status 429. */
const registrations = new Map<string, string | object | null>();
const lookups: Array<string> = [];
const realFetch = globalThis.fetch;
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;

const inDays = (days: number) => Date.now() + (days + 0.5) * DAY_MS;
const daysAhead = (days: number) => new Date(inDays(days)).toISOString();
const stored = (date: string | number = Date.now()) => new Date(date).toISOString().slice(0, -1).replace("T", " ");
const history = () => testDb.store.getAll("SELECT type, monitor_id, days FROM notification_sent_history ORDER BY id");
const rowOf = (domain: string) => testDb.store.getRow("SELECT * FROM domain_expiry WHERE domain = ?", [domain]);
const link = (id: number, name: string, config: string): LinkedNotification => ({
    id,
    name,
    config,
    linkID: id,
    lastAttemptAt: null,
});

/** Waits until the history has `count` alerts, and returns their types. */
const recordedTypes = async (count: number) => {
    const end = performance.now() + 2000;
    while ((await history()).length < count && performance.now() < end) {
        await Bun.sleep(5);
    }
    return (await history()).map(({ type }) => type);
};

const answerFromRecords = async (input: string | URL | Request, init?: RequestInit) => {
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
    const answer = registrations.get(domain);
    if (typeof answer === "object") {
        return Response.json(answer);
    }
    return answer
        ? Response.json({
              events: [
                  { eventAction: "registration", eventDate: "2015-05-26T15:29:31Z" },
                  { eventAction: "expiration", eventDate: answer },
              ],
          })
        : new Response("", { status: 429 });
};

describe("Domain Expiry", () => {
    let notifications: Array<LinkedNotification>;
    let domains: ReturnType<typeof makeDomains>;

    beforeAll(async () => {
        fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
            Object.assign(answerFromRecords, { preconnect: realFetch.preconnect })
        );
        await testDb.create();
        domains = makeDomains(testDb.store, {
            deliver: async (config, text) => {
                await sendNotification(
                    registry,
                    Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(config),
                    text
                );
            },
            linked: () => notifications,
        });
    });

    beforeEach(() => {
        notifications = [];
        lookups.length = 0;
        registrations.clear();
        registrations.set("google.com", "2028-09-14T04:00:00Z");
    });

    afterAll(async () => {
        await domains.dispose();
        await runtime.dispose();
        await testDb.destroy();
        fetchSpy.mockRestore();
    });

    test("the date of a .wiki domain with no A record is stored", async () => {
        registrations.set("google.wiki", "2027-11-26T23:59:59Z");
        await domains.check({ id: 1, name: "Wiki", type: "ping", hostname: "google.wiki" });
        expect(await rowOf("google.wiki")).toMatchObject({ expiry: "2027-11-26 23:59:59.000" });
        expect(lookups).toEqual(["google.wiki"]);
    });

    describe("support()", () => {
        test.each([
            ["a domain", "https://www.google.com", "google.com", "com"],
            ["a subdomain", "https://api.staging.example.com/v1/users", "example.com", "com"],
            ["a public suffix of several levels", "https://record.com.br", "record.com.br", "br"],
            ["a complex subdomain", "https://mail.subdomain.example.org", "example.org", "org"],
            ["a port", "https://example.com:8080/api", "example.com", "com"],
            ["query parameters", "https://example.com/search?q=test&page=1", "example.com", "com"],
        ])("names the domain of an address with %s", async (_name, url, domain, tld) => {
            expect(await domains.support({ type: "http", url })).toEqual({ domain, tld });
        });

        test.each([
            ["an empty target", { type: "http", url: "" }, "missing_target", {}],
            ["no target", { type: "http" }, "missing_target", {}],
            ["a target that is null", { type: "http", url: null }, "missing_target", {}],
            ["a type without a domain", { type: "manual", url: "https://example.com" }, "monitor_type", {}],
            ["no type", { url: "https://example.com" }, "monitor_type", {}],
            [
                "a name that ICANN does not manage",
                { type: "http", url: "https://example.local" },
                "is_icann",
                { domain: "example.local", publicSuffix: "local" },
            ],
        ])("refuses %s", async (_name, target, reason, meta) => {
            await expect(domains.support(target)).rejects.toMatchObject({
                message: `domain_expiry_unsupported_${reason}`,
                meta,
            });
        });

        test("refuses a top-level domain without an RDAP server, and the check says so in the log", async () => {
            const target = { type: "ping", hostname: "example.gr" };
            await expect(domains.support(target)).rejects.toMatchObject({
                message: "domain_expiry_unsupported_unsupported_tld_no_rdap_endpoint",
                meta: { publicSuffix: "gr" },
            });
            domains.logged.length = 0;
            await domains.check({ id: 1, name: "Greek", ...target });
            expect(domains.logged).toEqual([
                {
                    module: "domain_expiry",
                    level: "warn",
                    parts: [
                        "Domain expiry unsupported for '.gr' because its RDAP endpoint is not listed in the IANA database.",
                    ],
                },
            ]);
        });
    });

    const google = { id: 1, name: "Google", type: "http", url: "https://www.google.com" };

    test("the date and the time of the lookup are stored", async () => {
        const before = Date.now();
        await domains.check(google);
        const row = await rowOf("google.com");
        expect(row?.expiry).toBe("2028-09-14 04:00:00.000");
        expect(Date.parse(`${String(row?.last_check)}Z`)).toBeGreaterThanOrEqual(before);
    });

    test("the owner of a domain that expires gets a message", async () => {
        await domains.setLimits([3650]);
        const hook = startMockWebhook();
        const config = { type: "webhook", httpMethod: "post", webhookContentType: "json", webhookURL: hook.url };
        notifications = [link(9, "Testhook", JSON.stringify(config))];
        try {
            await domains.check(google);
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
    ])("nothing is sent for a domain with %s", async (_name, expiry) => {
        const target = { type: "ping", hostname: "unknown.com" };
        if (expiry !== undefined) {
            await testDb.store.exec("INSERT INTO domain_expiry (domain, expiry) VALUES ('unknown.com', ?)", [expiry]);
        }
        const hook = startMockWebhook();
        const config = { type: "webhook", httpMethod: "post", webhookContentType: "json", webhookURL: hook.url };
        notifications = [link(9, "Testhook", JSON.stringify(config))];
        try {
            expect(await domains.find(target)).toBeNull();
            await domains.check({ id: 1, name: "Unknown", ...target });
            expect(hook.requests).toEqual([]);
            expect(await domains.find(target)).toBeNull();
        } finally {
            await hook.stop();
            await testDb.store.exec("DELETE FROM domain_expiry WHERE domain = 'unknown.com'");
        }
    });

    describe("over several checks", () => {
        const domain = "several-checks.com";
        const target = { type: "ping", hostname: domain };
        const row = () => rowOf(domain);
        const first = link(1, "First", '{"to":"first"}');
        const second = link(2, "Second", '{"to":"second"}');
        const Recipient = Schema.Struct({ to: Schema.String });
        const linked = new Map<number, ReadonlyArray<LinkedNotification>>();
        let recipients: Array<string>;
        let messages: Array<string>;
        let send: (to: string) => Promise<void>;
        let service: ReturnType<typeof makeDomains>;

        /** The days that the messages name. */
        const alerts = () => messages.map((message) => Number(/expire in (-?\d+) days/.exec(message)?.[1]));
        const errors = () => service.logged.filter(({ level }) => level === "error");

        const start = () =>
            makeDomains(testDb.store, {
                deliver: async (config, text) => {
                    const { to } = Schema.decodeUnknownSync(Recipient)(config);
                    recipients.push(to);
                    messages.push(text);
                    await send(to);
                },
                linked: (monitorID) => linked.get(monitorID) ?? [],
            });

        /** A restarted server keeps the database, but not what it had in memory. */
        async function restart() {
            await service.dispose();
            service = start();
        }

        /** What every heartbeat of a monitor does, until its alerts are sent. */
        async function check(
            list: ReadonlyArray<LinkedNotification> = [first],
            monitorID = 1,
            watched: Parameters<typeof service.support>[0] = target
        ) {
            linked.set(monitorID, list);
            await service.check({ id: monitorID, name: "Several", ...watched });
        }

        const record = (days: number) =>
            testDb.store.exec(
                "INSERT INTO notification_sent_history (type, monitor_id, days) VALUES (?, 1, ?), ('domain:another.com:1', 1, ?)",
                [`domain:${domain}:1`, days, days]
            );

        async function store({ expiry, last_check = stored() }: { expiry: unknown; last_check?: unknown }) {
            await testDb.store.exec("DELETE FROM domain_expiry WHERE domain = ?", [domain]);
            await testDb.store.exec("INSERT INTO domain_expiry (domain, expiry, last_check) VALUES (?, ?, ?)", [
                domain,
                expiry,
                last_check,
            ]);
        }

        const dayPasses = () =>
            testDb.store.exec("UPDATE domain_expiry SET last_check = ? WHERE domain = ?", [
                stored(Date.now() - 25 * 3_600_000),
                domain,
            ]);

        beforeEach(async () => {
            linked.clear();
            messages = [];
            recipients = [];
            send = async () => {};
            service = start();
            await testDb.store.exec("DELETE FROM notification_sent_history");
            await testDb.store.exec("DELETE FROM domain_expiry WHERE domain = ?", [domain]);
            await service.setLimits([7, 14, 21]);
        });

        afterEach(async () => {
            setSystemTime();
            await service.dispose();
        });

        test("a config that is not JSON does not reach the log", async () => {
            await store({ expiry: stored(inDays(5)) });
            await check([link(1, "First", "walrus99 quokka")]);
            expect(errors()).toHaveLength(1);
            expect(Bun.inspect(errors())).toContain("First");
            expect(Bun.inspect(errors())).not.toMatch(/walrus99|quokka/);
            expect(recipients).toEqual([]);
        });

        test("alerts that cannot be prepared are logged and do not fail the check", async () => {
            registrations.set(domain, daysAhead(5));
            await testDb.store.exec("DELETE FROM setting WHERE key = 'domainExpiryNotifyDays'");
            await restart();
            await testDb.store.exec(
                "CREATE TRIGGER refuse_days BEFORE INSERT ON setting WHEN NEW.key = 'domainExpiryNotifyDays' BEGIN SELECT RAISE(ABORT, 'refused'); END"
            );
            try {
                await check();
            } finally {
                await testDb.store.exec("DROP TRIGGER refuse_days");
            }
            expect(errors()).toEqual([
                {
                    module: "domain_expiry",
                    level: "error",
                    parts: [
                        "Cannot send the domain alerts of Several:",
                        expect.objectContaining({ message: "refused" }),
                    ],
                },
            ]);
            expect(messages).toEqual([]);
        });

        test("looks the domain up once a day", async () => {
            registrations.set(domain, daysAhead(100));
            await check();
            await check();
            expect(lookups).toEqual([domain]);
            await dayPasses();
            await check();
            await check();
            expect(lookups).toEqual([domain, domain]);
            expect(alerts()).toEqual([]);
        });

        test("alerts once per threshold, and again after a renewal", async () => {
            for (const days of [22, 21, 20, 14, 8, 7, 0, -1, 300, 21]) {
                registrations.set(domain, daysAhead(days));
                await store({ ...(await row()), expiry: (await row())?.expiry ?? null, last_check: null });
                await check();
                await check();
            }
            expect(alerts()).toEqual([21, 14, 7, 21]);
        });

        test("alerts at the only threshold again after a renewal to a date just before it", async () => {
            await service.setLimits([7]);
            for (const days of [6, 10, 7]) {
                registrations.set(domain, daysAhead(days));
                await dayPasses();
                await check();
                await check();
            }
            expect(alerts()).toEqual([6, 7]);
        });

        test("does not repeat an alert when the date is corrected by up to a day", async () => {
            const start = Date.now() + 7.5 * DAY_MS;
            for (const correction of [0, 1000, 14 * 3_600_000, 24 * 3_600_000, 1000]) {
                registrations.set(domain, new Date(start + correction).toISOString());
                await dayPasses();
                await check();
            }
            expect(alerts()).toEqual([7]);
        });

        test("alerts for a renewed domain that was not checked until close to its new date", async () => {
            registrations.set(domain, daysAhead(5));
            await store({ expiry: stored(daysAhead(-360)), last_check: null });
            await record(7);
            await check();
            await check();
            expect(alerts()).toEqual([5]);
            expect((await history()).map(({ type }) => type)).toEqual(["domain:another.com:1", `domain:${domain}:1`]);
        });

        test("alerts once when monitors of one domain are checked at the same time", async () => {
            registrations.set(domain, daysAhead(5));
            await Promise.all([check([first], 1), check([first], 2), check([first], 3)]);
            await check([first], 2);
            expect(errors()).toEqual([]);
            expect([lookups, alerts()]).toEqual([[domain], [5]]);
            expect(await history()).toHaveLength(1);
        });

        test("asks once for a domain that several monitors need while it is looked up", async () => {
            const answer = Promise.withResolvers<null>();
            const asked: Array<string> = [];
            const sharing = makeDomains(testDb.store, {
                rdap: {
                    serverOf: () => Effect.succeed("https://rdap.test/"),
                    expiryOf: (_server, name) =>
                        Effect.promise(() => {
                            asked.push(name);
                            return answer.promise;
                        }),
                },
            });
            const checks = [1, 2, 3].map((id) =>
                sharing.check({ id, name: "Site", type: "ping", hostname: "shared.com" })
            );
            await Bun.sleep(50);
            answer.resolve(null);
            await Promise.all(checks);
            await sharing.dispose();
            expect(asked).toEqual(["shared.com"]);
        });

        test("sends to the notifications of a monitor at the same time", async () => {
            registrations.set(domain, daysAhead(5));
            const secondIsSent = Promise.withResolvers<string>();
            const answers: Array<string> = [];
            send = async (to) => {
                if (to === "second") {
                    secondIsSent.resolve("sent meanwhile");
                } else {
                    answers.push(await Promise.race([secondIsSent.promise, Bun.sleep(1000).then(() => "waited")]));
                }
            };
            await check([first, second]);
            expect(answers).toEqual(["sent meanwhile"]);
        });

        test("keeps an alert recorded that is sent during a lookup", async () => {
            const expiry = daysAhead(5);
            registrations.set(domain, expiry);
            const delivery = Promise.withResolvers<void>();
            const started = Promise.withResolvers<void>();
            send = async () => {
                started.resolve();
                await delivery.promise;
            };
            const slow = check();
            await started.promise;
            await dayPasses();
            const lookup = Promise.withResolvers<void>();
            const asked = Promise.withResolvers<void>();
            fetchSpy.mockImplementationOnce(
                Object.assign(
                    async (...request: Parameters<typeof answerFromRecords>) => {
                        asked.resolve();
                        await lookup.promise;
                        return answerFromRecords(...request);
                    },
                    { preconnect: realFetch.preconnect }
                )
            );
            const later = check([first], 2);
            await asked.promise;
            delivery.resolve();
            await slow;
            lookup.resolve();
            await later;
            await check();
            expect(alerts()).toEqual([5]);
            expect(await history()).toHaveLength(1);
        });

        test("keeps the stored date when a lookup fails, still alerts, and waits a day to retry", async () => {
            const expiry = stored(daysAhead(5));
            await store({ expiry, last_check: null });
            await check();
            await check();
            expect([lookups, alerts()]).toEqual([[domain], [5]]);
            expect(await row()).toMatchObject({ expiry });
        });

        test("sends nothing for a month and day that do not exist", async () => {
            await store({ expiry: "2000-13-40 00:00:00.000" });
            await check();
            expect(alerts()).toEqual([]);
            expect(await history()).toEqual([]);
        });

        describe("with dates stored as numbers", () => {
            test("looks the domain up once a day and alerts", async () => {
                const expiry = inDays(5);
                await store({ expiry, last_check: Date.now() - 3_600_000 });
                await check();
                await check();
                expect([lookups, alerts()]).toEqual([[], [5]]);
                expect(await history()).toHaveLength(1);
                expect(await service.find(target)).toEqual({ expiry: new Date(expiry), daysRemaining: 5 });
                await store({ expiry, last_check: Date.now() - 25 * 3_600_000 });
                await check();
                expect(lookups).toEqual([domain]);
            });

            test("keeps the date when a lookup fails", async () => {
                const expiry = inDays(5);
                await store({ expiry, last_check: null });
                await check();
                await check();
                expect([lookups, alerts()]).toEqual([[domain], [5]]);
                expect(await row()).toMatchObject({ expiry });
            });

            test("does not repeat an alert when the date is unchanged, but after a renewal", async () => {
                const expiry = inDays(5);
                registrations.set(domain, new Date(expiry).toISOString());
                await store({ expiry, last_check: null });
                await record(7);
                await check();
                expect([lookups, alerts()]).toEqual([[domain], []]);
                expect(await history()).toHaveLength(2);
                expect(await row()).toMatchObject({ expiry: stored(expiry) });

                await store({ expiry: inDays(-360), last_check: null });
                await check();
                expect(alerts()).toEqual([5]);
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
            expect(alerts()).toEqual([5]);
        });

        test.each([
            ["an invalid date", { events: [{ eventAction: "expiration", eventDate: "soon" }] }],
            ["no date", { events: [null, { eventAction: "expiration" }] }],
            ["events that are no list", { events: {} }],
            ["no object", null],
        ])("waits a day to retry when the RDAP server answers with %s", async (_name, answer) => {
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
            expect([...recipients].sort()).toEqual(["first", "second"]);
        });

        test("does not let a notification that hangs delay the others or block its own next attempt", async () => {
            registrations.set(domain, daysAhead(5));
            const answers: Array<{ promise: Promise<void>; resolve: () => void }> = [];
            send = async (to) => {
                if (to === "first") {
                    const answer = Promise.withResolvers<void>();
                    answers.push(answer);
                    await answer.promise;
                }
            };
            const checks = [check([first], 1)];
            await check([second], 2);
            expect(await recordedTypes(1)).toEqual([`domain:${domain}:2`]);
            await check([first, second]);
            // Two monitors that share a lookup may alert in any order.
            expect([...recipients].sort()).toEqual(["first", "second"]);

            const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 61 * 60_000);
            try {
                checks.push(check([first, second]));
                while (answers.length < 2) {
                    await Bun.sleep(5);
                }
                for (const { resolve } of answers) {
                    resolve();
                }
                await Promise.all(checks);
                expect(errors()).toEqual([]);
            } finally {
                clock.mockRestore();
            }
            expect([...recipients].sort()).toEqual(["first", "first", "second"]);
            expect(await recordedTypes(2)).toEqual([`domain:${domain}:2`, `domain:${domain}:1`]);
        });

        /** Starts an alert at 3 days, changes the date while it is being delivered, and ends the delivery. */
        async function changeDateDuringDelivery(newDate: (start: string) => string) {
            const start = daysAhead(3);
            registrations.set(domain, start);
            const delivery = Promise.withResolvers<void>();
            const started = Promise.withResolvers<void>();
            send = async () => {
                started.resolve();
                await delivery.promise;
            };
            const slow = check();
            await started.promise;
            registrations.set(domain, newDate(start));
            await dayPasses();
            await check();
            expect(alerts()).toEqual([3]);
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
            expect(alerts()).toEqual([3, 6]);
            expect(await history()).toEqual([{ type: `domain:${domain}:1`, monitor_id: 1, days: 7 }]);
        });

        test("does not start a third delivery when the first ends during the second, after a renewal", async () => {
            const start = Date.now();
            registrations.set(domain, daysAhead(3));
            const deliveries: Array<{ promise: Promise<void>; resolve: () => void }> = [];
            send = async () => {
                const delivery = Promise.withResolvers<void>();
                deliveries.push(delivery);
                await delivery.promise;
            };
            const started = async (count: number) => {
                while (deliveries.length < count) {
                    await Bun.sleep(1);
                }
            };
            const slow = check();
            await started(1);
            registrations.set(domain, daysAhead(6));
            await dayPasses();
            setSystemTime(start + 61 * 60_000);
            const next = check();
            await started(2);
            deliveries[0]?.resolve();
            await slow;
            const third = check();
            await Bun.sleep(20);
            for (const { resolve } of deliveries) {
                resolve();
            }
            await Promise.all([next, third]);
            expect(alerts()).toEqual([3, 6]);
        });

        test("records a slow delivery when the date is only corrected", async () => {
            await changeDateDuringDelivery((date) => new Date(Date.parse(date) + 3_600_000).toISOString());
            expect(await history()).toEqual([{ type: `domain:${domain}:1`, monitor_id: 1, days: 7 }]);
            await check();
            expect(alerts()).toEqual([3]);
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
                await check();
            } finally {
                await testDb.store.exec("DROP TRIGGER refuse_date");
            }
            expect(await history()).toHaveLength(1);
            await check();
            expect(alerts()).toEqual([3, 6]);
        });

        test("treats every spelling of a domain as one", async () => {
            registrations.set("xn--mnchen-3ya.com", daysAhead(5));
            const hosts = [
                "münchen.com",
                "www.MÜNCHEN.com",
                "xn--mnchen-3ya.com",
                "XN--MNCHEN-3YA.COM.",
                "mu\u0308nchen.com",
            ];
            for (const [index, hostname] of hosts.entries()) {
                const watched = { type: "ping", hostname };
                expect(await service.support(watched)).toEqual({ domain: "xn--mnchen-3ya.com", tld: "com" });
                await check([first], index, watched);
            }
            expect(lookups).toEqual(["xn--mnchen-3ya.com"]);
            expect(messages).toEqual(["Domain name münchen.com will expire in 5 days"]);
        });

        test("shares the history with certificate alerts without touching them", async () => {
            const see = (fingerprint256: string) =>
                certificates(({ save }) => save(1, JSON.stringify({ certInfo: { fingerprint256 } })));
            const domainRow = { type: `domain:${domain}:1`, monitor_id: 1, days: 7 };
            const certificateRow = { type: "certificate", monitor_id: 1, days: 7 };

            registrations.set(domain, daysAhead(5));
            await check([first], 1);
            expect(await certificates(({ wasAnnounced }) => wasAnnounced(1, 7))).toBe(false);
            await certificates(({ recordNotice }) => recordNotice(1, 7));
            expect(await certificates(({ wasAnnounced }) => wasAnnounced(1, 7))).toBe(true);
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
                await see("old");
                await see("new");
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
                await store({ expiry: stored(String(registrations.get(domain))), last_check });
                await check();
                await check();
                expect([lookups, alerts()]).toEqual([[domain], [5]]);
            });

            test("forgets an alert for clearly fewer days than remain", async () => {
                registrations.set(domain, daysAhead(20));
                await store({ expiry: stored(String(registrations.get(domain))), last_check });
                await record(7);
                await check();
                await check();
                expect(alerts()).toEqual([20]);
                registrations.set(domain, daysAhead(7));
                await dayPasses();
                await check();
                await check();
                expect(alerts()).toEqual([20, 7]);
            });

            test("sends the alert again when an invalid date may hide a renewal", async () => {
                registrations.set(domain, daysAhead(5));
                await store({ expiry: "Invalid Date" });
                await record(7);
                await check();
                await check();
                expect(alerts()).toEqual([5]);
            });

            test("recovers from an invalid date and an old check, and alerts from then on", async () => {
                await service.setLimits([21, 14, 7]);
                const start = Date.now();
                registrations.set(domain, daysAhead(22));
                await store({ expiry: "Invalid Date", last_check });
                await check();
                expect(await row()).toMatchObject({ expiry: stored(String(registrations.get(domain))) });
                expect([lookups, alerts()]).toEqual([[domain], []]);
                for (const day of [1, 8, 15]) {
                    setSystemTime(start + day * DAY_MS + 60_000);
                    await check();
                    await check();
                }
                expect(alerts()).toEqual([21, 14, 7]);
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
                registrations.set(domain, new Date(start + 6.5 * DAY_MS).toISOString());
                setSystemTime(start + 25 * 3_600_000);
                await check();
                await check();
                expect([lookups, alerts()]).toEqual([[domain, domain], [5]]);
            });

            test("looks up once at the first check and then once a day when the last check never moved", async () => {
                const start = Date.now();
                registrations.set(domain, daysAhead(200));
                await store({ expiry: stored(String(registrations.get(domain))), last_check });
                const counts: Array<number> = [];
                for (const hours of [0, 1, 23, 25, 26, 48, 50, 51]) {
                    setSystemTime(start + hours * 3_600_000);
                    await restart();
                    await check();
                    counts.push(lookups.length);
                }
                expect(counts).toEqual([1, 1, 1, 2, 2, 2, 3, 3]);
                expect(alerts()).toEqual([]);
            });

            test("sends one alert per threshold for two monitors that share a notification, across restarts", async () => {
                await service.setLimits([21, 14, 7]);
                const start = Date.now();
                registrations.set(domain, daysAhead(23));
                await store({ expiry: stored(String(registrations.get(domain))), last_check });
                for (let day = 0; day <= 24; day++) {
                    for (const minute of [0, 1, 2]) {
                        setSystemTime(start + day * DAY_MS + minute * 60_000);
                        await Promise.all([check([first], 1), check([first], 2)]);
                    }
                    await restart();
                    await check([first], 2);
                    await check([first], 1);
                }
                expect(alerts()).toEqual([21, 14, 7]);
                expect(await history()).toHaveLength(3);
            });

            test("replaces an invalid date at once", async () => {
                registrations.set(domain, daysAhead(5));
                await store({ expiry: "Invalid Date" });
                await check();
                await check();
                expect([lookups, alerts()]).toEqual([[domain], [5]]);
            });
        });
    });
});
