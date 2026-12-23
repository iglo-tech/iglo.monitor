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
import { Sqlite, SqliteError } from "@/server/services/sqlite";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

type KeepPeriod = Schema.Json | undefined;

const NOW = Date.parse("2030-06-15T12:00:00Z");
const DAY_SECONDS = 86_400;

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
             VALUES (1, 'monitor', '[]', '{}', '[]')`
        );
        return { directory, store };
    }),
    ({ directory, store }) =>
        Effect.promise(async () => {
            await store.close();
            fs.rmSync(directory, { recursive: true, force: true });
        })
);

/** Runs the job at NOW against a real database and reports what it left behind. */
const runJob = (options: { keepPeriod: KeepPeriod; important?: boolean; failOn?: string }) =>
    Effect.gen(function* () {
        const { store } = yield* testStore;
        const settings = new Map<string, KeepPeriod>([["keepDataPeriodDays", options.keepPeriod]]);
        let resets = 0;

        yield* Effect.promise(async () => {
            for (const age of [0, 2, 29, 31, 366]) {
                for (let copy = 0; copy < (age === 0 ? 100 : 1); copy++) {
                    await store.exec(
                        "INSERT INTO heartbeat (monitor_id, status, msg, time, important) VALUES (1, 1, ?, ?, ?)",
                        [String(age), daysAgo(age), options.important ?? true]
                    );
                }
                await store.exec(
                    "INSERT INTO stat_daily (monitor_id, timestamp, ping, up, down) VALUES (1, ?, 1, 1, 0)",
                    [NOW / 1000 - age * DAY_SECONDS]
                );
            }
        });

        const sqlite = Layer.effect(
            Sqlite,
            Effect.map(Sqlite, (real) => ({
                ...real,
                exec: (sql: string, params?: Array<unknown>) =>
                    options.failOn !== undefined && sql.includes(options.failOn)
                        ? Effect.fail(new SqliteError({ message: "disk I/O error", cause: null }))
                        : real.exec(sql, params),
            }))
        ).pipe(Layer.provide(Sqlite.layerFromStore(store)));
        const services = Layer.mergeAll(
            sqlite,
            SettingsStore.layerFromSettings({
                get: async (key) => settings.get(key),
                set: async (key, value) => void settings.set(key, value),
            }),
            HeartbeatCache.layerFromDataPlane({ reset: () => resets++ })
        );

        yield* TestClock.setTime(NOW);
        const result = yield* DataRetention.use((retention) => retention.clearOldData).pipe(
            Effect.provide(DataRetention.layer.pipe(Layer.provide(services))),
            Effect.result
        );

        const heartbeats = yield* Effect.promise(() => store.getAll("SELECT DISTINCT msg FROM heartbeat ORDER BY id"));
        const days = yield* Effect.promise(() => store.getAll("SELECT timestamp FROM stat_daily ORDER BY id"));
        return {
            result,
            heartbeats: decodeHeartbeats(heartbeats).map((row) => Number(row.msg)),
            dailyStats: decodeDays(days).map((row) => (NOW / 1000 - row.timestamp) / DAY_SECONDS),
            keepPeriod: settings.get("keepDataPeriodDays"),
            resets,
        };
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise);

describe("DataRetention.clearOldData", () => {
    test("deletes heartbeats and daily statistics older than the period", async () => {
        const outcome = await runJob({ keepPeriod: 30 });

        expect(outcome.result._tag).toBe("Success");
        expect(outcome.heartbeats).toEqual([0, 2, 29]);
        expect(outcome.dailyStats).toEqual([0, 2, 29]);
        expect(outcome.resets).toBe(1);
    });

    test("keeps only the newest rows of heartbeats that are not important", async () => {
        const outcome = await runJob({ keepPeriod: 30, important: false });

        expect(outcome.heartbeats).toEqual([0]);
    });

    test.each([null, undefined])("stores the default period when the setting is %p", async (keepPeriod) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.keepPeriod).toBe(365);
        expect(outcome.heartbeats).toEqual([0, 2, 29, 31]);
    });

    test.each(["soon", false, {}])("replaces the unreadable period %p with the default", async (keepPeriod) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.keepPeriod).toBe(365);
        expect(outcome.heartbeats).toEqual([0, 2, 29, 31]);
    });

    test("reads a period stored as text", async () => {
        const outcome = await runJob({ keepPeriod: "30" });

        expect(outcome.heartbeats).toEqual([0, 2, 29]);
        expect(outcome.keepPeriod).toBe("30");
    });

    test.each([0, 1e12])("deletes nothing when the period is %p", async (keepPeriod) => {
        const outcome = await runJob({ keepPeriod });

        expect(outcome.heartbeats).toEqual([0, 2, 29, 31, 366]);
        expect(outcome.dailyStats).toEqual([0, 2, 29, 31, 366]);
        expect(outcome.resets).toBe(1);
    });

    test("logs a failed deletion and still resets the cached statistics", async () => {
        const outcome = await runJob({ keepPeriod: 30, failOn: "stat_daily" });

        expect(outcome.result._tag).toBe("Success");
        expect(outcome.heartbeats).toEqual([0, 2, 29]);
        expect(outcome.resets).toBe(1);
    });

    test("fails with SqliteError when the first cleanup fails", async () => {
        const outcome = await runJob({ keepPeriod: 30, failOn: "important = 0" });

        expect(outcome.result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "SqliteError", message: "disk I/O error" },
        });
        expect(outcome.resets).toBe(0);
    });
});
