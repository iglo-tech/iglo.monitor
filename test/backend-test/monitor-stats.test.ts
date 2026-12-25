/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import { makeStats } from "@/../test/stats";
import { DomainUnsupported } from "@/server/services/domain-expiry";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

const periods = {
    day: { uptime: 0.5, avgPing: 12.3456 },
    week: { uptime: 0.6, avgPing: 2 },
    month: { uptime: 0.75, avgPing: 1 },
    year: { uptime: 1, avgPing: null },
};
const stats = async () => periods;
const periodEvents = [
    ["avgPing", 1, 12.35],
    ["uptime", 1, 24, 0.5],
    ["uptime", 1, 720, 0.75],
    ["uptime", 1, "1y", 1],
];

let directory: string;
let store: SQLiteStore;

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-stats-"));
    store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO user (id, username, active) VALUES (1, 'owner', 1)");
    await store.exec(
        "INSERT INTO monitor (id, name, type, user_id, url, hostname, grpc_url) VALUES (1, 'Shop', 'http', 1, 'https://shop.example', 'host.example', 'grpc.example')"
    );
});

afterEach(async () => {
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

const events = (publisher: ReturnType<typeof makeStats>) => publisher.events.map(({ event }) => event);

test("the pages of the account get the uptime, the ping, the certificate and the domain", async () => {
    await store.exec("INSERT INTO monitor_tls_info (monitor_id, info_json) VALUES (1, '{\"valid\":true}')");
    const expiry = new Date("2027-01-02T03:04:05.000Z");
    const targets: Array<unknown> = [];
    const publisher = makeStats(store, {
        stats,
        findDomain: (target) =>
            Effect.sync(() => {
                targets.push(target);
                return { daysRemaining: 30, expiry };
            }),
    });

    await publisher.publish(1, 1);

    expect(events(publisher)).toEqual([
        ...periodEvents,
        ["certInfo", 1, '{"valid":true}'],
        ["domainInfo", 1, 30, expiry],
    ]);
    expect(new Set(publisher.events.map(({ userID }) => userID))).toEqual(new Set([1]));
    expect(targets).toEqual([
        { type: "http", url: "https://shop.example", hostname: "host.example", grpcUrl: "grpc.example" },
    ]);
});

test("nothing is read while the account has no page open", async () => {
    let reads = 0;
    const publisher = makeStats(
        store,
        {
            stats: async () => {
                reads += 1;
                return periods;
            },
        },
        [2]
    );

    await publisher.publish(1, 1);

    expect(reads).toBe(0);
    expect(publisher.events).toEqual([]);
});

test("a ping that is not known stays null, and a ping of zero stays zero", async () => {
    for (const avgPing of [null, 0]) {
        const publisher = makeStats(store, { stats: async () => ({ ...periods, day: { uptime: 1, avgPing } }) });
        await publisher.publish(1, 1);
        expect(events(publisher)[0]).toEqual(["avgPing", 1, avgPing]);
    }
});

test("a domain that is not supported leaves only its event out", async () => {
    const publisher = makeStats(store, {
        stats,
        findDomain: () => Effect.fail(new DomainUnsupported({ message: "domain_expiry_unsupported", meta: {} })),
    });

    await publisher.publish(1, 1);

    expect(events(publisher)).toEqual(periodEvents);
});

test("the events carry the ID as the caller wrote it", async () => {
    const publisher = makeStats(store, { stats });

    await publisher.publish(1, "1");

    expect(new Set(events(publisher).map(([, monitorID]) => monitorID))).toEqual(new Set(["1"]));
});

test("a monitor that is gone gets no domain", async () => {
    const publisher = makeStats(store, {
        stats,
        findDomain: () => Effect.succeed({ daysRemaining: 1, expiry: new Date(0) }),
    });

    await publisher.publish(1, 7);

    expect(events(publisher).map(([name]) => name)).toEqual(["avgPing", "uptime", "uptime", "uptime"]);
});

test("statistics that cannot be read fail with their reason", async () => {
    const publisher = makeStats(store, { stats: () => Promise.reject(new Error("the cache is broken")) });

    await expect(publisher.publish(1, 1)).rejects.toThrow("the cache is broken");
    expect(publisher.events).toEqual([]);
});
