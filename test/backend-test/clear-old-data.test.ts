import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { HeartbeatCache } from "@/server/services/heartbeat-cache";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

type KeepPeriod = Schema.Json | undefined;

const NOW = Date.parse("2030-06-15T12:00:00Z");
const DAY_SECONDS = 86_400;
/** In days. NOW is noon, so 30.25 is the morning of the day on which a 30-day period starts. */
const AGES = [0, 2, 29, 30.25, 31, 366];

const decodeHeartbeats = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ msg: Schema.String })));
const decodeDays = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ timestamp: Schema.Number })));
const daysAgo = (days: number) =>
    new Date(NOW - days * DAY_SECONDS * 1000).toISOString().replace("T", " ").slice(0, -1);

const testStore = Effect.acquireRelease(
    Effect.promise(async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-retention-"));
        const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
        await store.connect({
            sqlitePath: path.join(directory, "kuma.db"),
            templatePath: path.join(process.cwd(), "out/kuma.db"),
            testMode: true,
        });
        await store.exec(
            `INSERT INTO monitor (id, name, kafka_producer_brokers, kafka_producer_sasl_options, rabbitmq_nodes)
             VALUES (1, 'monitor', '[]', '{}', '[]'), (2, 'stopped', '[]', '{}', '[]')`
        );
        return { directory, store };
    }),
    ({ directory, store }) =>
        Effect.promise(async () => {
            await store.close();
            fs.rmSync(directory, { recursive: true, force: true });
        })
);

/** JSON has no Infinity, but a number that is too large is read as one. */
const toStored = (value: KeepPeriod) =>
    JSON.stringify(value, (_key, item: unknown) => (item === Infinity ? "too large" : item)).replaceAll(
        '"too large"',
        "1e999"
    );

/** Runs the job at NOW against a real database and reports what it left behind. */
const runJob = (options: { keepPeriod: KeepPeriod; important?: boolean; oldRows?: number; failOn?: string }) =>
    Effect.gen(function* () {
        const { store } = yield* testStore;
        let resets = 0;

        yield* Effect.promise(async () => {
            const transaction = await store.begin();
            for (let row = 0; row < (options.oldRows ?? 0); row++) {
                await transaction.exec("INSERT INTO heartbeat (monitor_id, status, msg, time) VALUES (2, 1, ?, ?)", [
                    String(row + 2),
                    daysAgo(row + 2),
                ]);
            }
            for (const age of AGES) {
                for (let copy = 0; copy < (age === 0 ? 100 : 1); copy++) {
                    await transaction.exec(
                        "INSERT INTO heartbeat (monitor_id, status, msg, time, important) VALUES (1, 1, ?, ?, ?)",
                        [String(age), daysAgo(age), options.important ?? true]
                    );
                }
                await transaction.exec(
                    "INSERT INTO stat_daily (monitor_id, timestamp, ping, up, down) VALUES (1, ?, 1, 1, 0)",
                    [NOW / 1000 - age * DAY_SECONDS]
                );
            }
            await transaction.commit();
        });

        const heartbeatAges = async (monitorId: number) => {
            const sql = "SELECT DISTINCT msg FROM heartbeat WHERE monitor_id = ? ORDER BY id";
            return decodeHeartbeats(await store.getAll(sql, [monitorId])).map((row) => Number(row.msg));
        };
        const failing = (operation: string) =>
            options.failOn !== undefined && operation.includes(options.failOn)
                ? Promise.reject(new Error("disk I/O error"))
                : null;
        const sqlite = Sqlite.layerFromStore({
            exec: (sql, params) => failing(sql) ?? store.exec(sql, params),
            getAll: (sql, params) => failing(sql) ?? store.getAll(sql, params),
            transact: (body, signal) => store.transact(body, signal),
        });
        const services = Layer.mergeAll(
            sqlite,
            SettingsStore.layer.pipe(Layer.provide(sqlite)),
            HeartbeatCache.layerFromDataPlane({ reset: () => resets++ })
        );

        if (options.keepPeriod !== undefined) {
            const value = toStored(options.keepPeriod);
            yield* Effect.promise(() =>
                store.exec("INSERT INTO setting (key, value) VALUES ('keepDataPeriodDays', ?)", [value])
            );
        }

        yield* TestClock.setTime(NOW);
        const result = yield* DataRetention.use((retention) => retention.clearOldData).pipe(
            Effect.provide(DataRetention.layer.pipe(Layer.provide(services))),
            Effect.result
        );

        const heartbeats = yield* Effect.promise(() => heartbeatAges(1));
        const stoppedMonitorAges = yield* Effect.promise(() => heartbeatAges(2));
        const keepPeriod: unknown = yield* Effect.promise(() =>
            store.getCell("SELECT value FROM setting WHERE key = 'keepDataPeriodDays'")
        );
        const days = yield* Effect.promise(() => store.getAll("SELECT timestamp FROM stat_daily ORDER BY id"));
        return {
            result,
            heartbeats,
            stoppedMonitorAges,
            dailyStats: decodeDays(days).map((row) => (NOW / 1000 - row.timestamp) / DAY_SECONDS),
            keepPeriod: JSON.parse(String(keepPeriod)),
            resets,
        };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

describe("DataRetention.clearOldData", () => {
    test("deletes heartbeats and daily statistics older than the period", async () => {
        const outcome = await runJob({ keepPeriod: 30 });

        expect(outcome.result._tag).toBe("Success");
        expect(outcome.heartbeats).toEqual([0, 2, 29]);
        expect(outcome.dailyStats).toEqual([0, 2, 29, 30.25]);
        expect(outcome.resets).toBe(1);
    });

    test("keeps only the newest rows of heartbeats that are not important", async () => {
        const outcome = await runJob({ keepPeriod: 30, important: false });

        expect(outcome.heartbeats).toEqual([0]);
    });

    test("keeps the newest 100 rows of a monitor that has no recent ones", async () => {
        const outcome = await runJob({ keepPeriod: 0, oldRows: 150 });

        expect(outcome.stoppedMonitorAges).toEqual(Array.from({ length: 100 }, (_, index) => index + 2));
    });

    test.each([null, undefined])("stores the default period when the setting is %p", async (keepPeriod) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.keepPeriod).toBe(365);
        expect(outcome.heartbeats).toEqual([0, 2, 29, 30.25, 31]);
    });

    test.each([
        ["soon"],
        [false],
        [{}],
        [{ toString: 1 }],
        [[]],
        [["soon"]],
        [Number.POSITIVE_INFINITY],
        [[Number.POSITIVE_INFINITY, 30]],
        ["9".repeat(400)],
    ])("neither deletes by age nor overwrites the unreadable period %p", async (keepPeriod) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.result._tag).toBe("Success");
        expect(outcome.keepPeriod).toEqual(keepPeriod);
        expect(outcome.heartbeats).toEqual(AGES);
        expect(outcome.dailyStats).toEqual(AGES);
        expect(outcome.resets).toBe(1);
    });

    test("reads a period stored as text", async () => {
        const outcome = await runJob({ keepPeriod: "30" });

        expect(outcome.heartbeats).toEqual([0, 2, 29]);
        expect(outcome.keepPeriod).toBe("30");
    });

    test.each([
        [[0], AGES],
        [["-1"], AGES],
        [[730], AGES],
        // JSON such as [0,1e309] is stored as text and parses to Infinity.
        [[0, Number.POSITIVE_INFINITY], AGES],
        [[730, Number.POSITIVE_INFINITY], AGES],
        [
            [30, Number.POSITIVE_INFINITY],
            [0, 2, 29],
        ],
        [[30], [0, 2, 29]],
        [
            [30, 7],
            [0, 2, 29],
        ],
        ["30 days", [0, 2, 29]],
    ])("still honours the stored value %j", async (keepPeriod, kept) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.heartbeats).toEqual(kept);
        expect(outcome.keepPeriod).toEqual(keepPeriod);
    });

    test.each([0, 1e12])("deletes nothing when the period is %p", async (keepPeriod) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.heartbeats).toEqual(AGES);
        expect(outcome.dailyStats).toEqual(AGES);
        expect(outcome.resets).toBe(1);
    });

    test("logs a failed deletion and still resets the cached statistics", async () => {
        const outcome = await runJob({ keepPeriod: 30, failOn: "stat_daily" });

        expect(outcome.result._tag).toBe("Success");
        expect(outcome.heartbeats).toEqual([0, 2, 29]);
        expect(outcome.resets).toBe(1);
    });

    test.each([
        ["important = 0", "SqliteError"],
        ["FROM setting", "SettingsError"],
    ])("a failure in %p fails the job with %s", async (failOn, tag) => {
        const outcome = await runJob({ keepPeriod: 30, failOn });

        expect(outcome.result).toMatchObject({ _tag: "Failure", failure: { _tag: tag, message: "disk I/O error" } });
        expect(outcome.resets).toBe(0);
    });
});
