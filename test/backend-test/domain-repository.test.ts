import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { makeRepositories } from "@/../test/repositories";
import { DomainRepository } from "@/server/repositories/domains";
import { SQLiteStore } from "@/server/sqlite-store";

const domain = "due.test";
const lookup = { domain, expiry: "2027-06-01 00:00:00.000", checkedAt: "2027-05-01 00:00:00.000" };
const alert = { domain, notificationID: 1, days: 14 };

let directory: string;
let store: SQLiteStore;
let runtime: ReturnType<typeof makeRepositories>;

const run = <A, E>(use: (domains: DomainRepository["Service"]) => Effect.Effect<A, E>) =>
    runtime.runPromise(DomainRepository.use(use));
const history = () => store.getAll("SELECT type, monitor_id, days FROM notification_sent_history ORDER BY id");

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-domains-"));
    store = new SQLiteStore({ modelMapping: {} });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
    await store.exec("INSERT INTO monitor (id, name) VALUES (1, 'site')");
    runtime = makeRepositories(store);
});

afterEach(async () => {
    await runtime.dispose();
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

test("a lookup is stored once per domain and keeps the columns of another program", async () => {
    await store.exec("ALTER TABLE domain_expiry ADD COLUMN extra TEXT DEFAULT 'kept'");
    expect(await run((domains) => domains.find(domain))).toBeUndefined();
    await run((domains) => domains.saveLookup({ ...lookup, expiry: null }, null));
    expect(await run((domains) => domains.find(domain))).toEqual({ expiry: null, last_check: lookup.checkedAt });
    await store.exec("UPDATE domain_expiry SET extra = 'changed'");
    await run((domains) => domains.saveLookup(lookup, null));
    expect(await run((domains) => domains.find(domain))).toEqual({
        expiry: lookup.expiry,
        last_check: lookup.checkedAt,
    });
    expect(await store.getAll("SELECT extra FROM domain_expiry")).toEqual([{ extra: "changed" }]);
});

test("an alert counts for its threshold and larger ones, per domain and notification", async () => {
    await run((domains) => domains.saveLookup(lookup, null));
    const was = (changes: Partial<typeof alert>) => run((domains) => domains.wasAlerted({ ...alert, ...changes }));
    expect(await was({})).toBe(false);
    await run((domains) => domains.recordAlert(alert, 1, lookup.expiry));
    await run((domains) => domains.recordAlert(alert, 1, lookup.expiry));
    expect(await history()).toEqual([{ type: "domain:due.test:1", monitor_id: 1, days: 14 }]);
    expect([
        await was({}),
        await was({ days: 21 }),
        await was({ days: 7 }),
        await was({ notificationID: 2 }),
        await was({ domain: "other.test" }),
    ]).toEqual([true, true, false, false, false]);
});

test("an alert is not recorded if the domain was renewed or is unknown", async () => {
    await run((domains) => domains.recordAlert(alert, 1, lookup.expiry));
    await run((domains) => domains.saveLookup({ ...lookup, expiry: "2028-06-01 00:00:00.000" }, null));
    await run((domains) => domains.recordAlert(alert, 1, lookup.expiry));
    expect(await history()).toEqual([]);
});

test.each([
    ["all" as const, []],
    [14, [14, 21]],
    [null, [7, 14, 21]],
])("a lookup forgets the alerts of its domain only: %p", async (forget, left) => {
    const others = ["domain:due.test.example:1", "domain:DUE.test:1", "certificate"];
    for (const type of ["domain:due.test:1", ...others]) {
        for (const days of [7, 14, 21]) {
            await store.exec("INSERT INTO notification_sent_history (type, monitor_id, days) VALUES (?, 1, ?)", [
                type,
                days,
            ]);
        }
    }
    await run((domains) => domains.saveLookup(lookup, forget));
    const rows = await history();
    expect(rows.filter(({ type }) => type === "domain:due.test:1").map(({ days }) => days)).toEqual(left);
    expect(rows.filter(({ type }) => type !== "domain:due.test:1")).toHaveLength(9);
});

test("a refused lookup keeps the alerts", async () => {
    await run((domains) => domains.saveLookup(lookup, null));
    await run((domains) => domains.recordAlert(alert, 1, lookup.expiry));
    await store.exec(
        "CREATE TRIGGER refuse BEFORE UPDATE ON domain_expiry BEGIN SELECT RAISE(ABORT, 'refused by the database'); END"
    );
    const result = await run((domains) => Effect.result(domains.saveLookup(lookup, "all")));
    expect(Result.isFailure(result) && result.failure.message).toContain("refused by the database");
    expect(await history()).toHaveLength(1);
});
