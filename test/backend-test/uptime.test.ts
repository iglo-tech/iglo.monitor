import { describe, expect, test } from "bun:test";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { Uptime } from "@/server/uptime";
import type { UptimeRow } from "@/server/uptime";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2023, 7, 12, 20, 46, 59);

const seconds = (year: number, month: number, day: number, hour = 0, minute = 0) =>
    Date.UTC(year, month - 1, day, hour, minute) / 1000;
const empty = () => new Uptime({ minute: [], hour: [], day: [] });
const row = (timestamp: number, up: number, down = 0): UptimeRow => ({
    timestamp,
    up,
    down,
    avgPing: 10,
    minPing: 10,
    maxPing: 10,
    extras: {},
});

function add(uptime: Uptime, now: number, status: number, ping = Number.NaN) {
    const { change, commit } = uptime.stage(status, ping, now);
    commit();
    return change;
}

describe("Uptime", () => {
    test("puts a beat into the minute, hour and day in UTC that it falls into", () => {
        const { buckets } = add(empty(), START, UP, 5);
        expect(buckets.minute.timestamp).toBe(seconds(2023, 8, 12, 20, 46));
        expect(buckets.hour.timestamp).toBe(seconds(2023, 8, 12, 20));
        expect(buckets.day.timestamp).toBe(seconds(2023, 8, 12));

        const midnight = add(empty(), Date.UTC(2023, 7, 13), UP, 5).buckets;
        expect([midnight.minute.timestamp, midnight.hour.timestamp, midnight.day.timestamp]).toEqual(
            Array.from({ length: 3 }, () => seconds(2023, 8, 13))
        );
    });

    test("tells which stored minutes and hours are too old", () => {
        expect(add(empty(), START, UP, 5).keepFrom).toEqual({
            minute: seconds(2023, 8, 11, 20, 46),
            hour: seconds(2023, 7, 13, 20),
        });
    });

    test.each([
        { name: "no beat", beats: [], uptime: 0, avgPing: null },
        { name: "up", beats: [[UP, 100]], uptime: 1, avgPing: 100 },
        {
            name: "three times up",
            beats: [
                [UP, 0],
                [UP, 100],
                [UP, 400],
            ],
            uptime: 1,
            avgPing: 500 / 3,
        },
        { name: "maintenance", beats: [[MAINTENANCE]], uptime: 0, avgPing: null },
        { name: "pending", beats: [[PENDING]], uptime: 0, avgPing: null },
        { name: "down", beats: [[DOWN]], uptime: 0, avgPing: null },
        { name: "down, then up", beats: [[DOWN], [UP, 0.5]], uptime: 0.5, avgPing: 0.5 },
        { name: "up, then down", beats: [[UP, 123], [DOWN]], uptime: 0.5, avgPing: 123 },
        { name: "up with maintenance", beats: [[UP, 7], [MAINTENANCE]], uptime: 1, avgPing: 7 },
    ])("counts $name in every period", ({ beats, uptime: expected, avgPing }) => {
        const uptime = empty();
        for (const [status = UP, ping] of beats) {
            add(uptime, START, status, ping);
        }
        const summary = { uptime: expected, avgPing };
        expect(uptime.stats(START)).toEqual({ day: summary, week: summary, month: summary, year: summary });
    });

    test("keeps the lowest, highest and average ping, and counts maintenance", () => {
        const uptime = empty();
        add(uptime, START, UP, 30);
        add(uptime, START, UP, 10);
        add(uptime, START, DOWN, 999);
        add(uptime, START, MAINTENANCE);
        const { buckets } = add(uptime, START, MAINTENANCE);
        expect(buckets.day).toEqual({
            timestamp: seconds(2023, 8, 12),
            up: 2,
            down: 1,
            avgPing: 20,
            minPing: 10,
            maxPing: 30,
            extras: { maintenance: 2 },
        });
        expect(uptime.points("day", 1, START)).toEqual([
            expect.objectContaining({
                timestamp: seconds(2023, 8, 12),
                up: 2,
                down: 1,
                avgPing: 20,
                minPing: 10,
                maxPing: 30,
                maintenance: 2,
            }),
        ]);
    });

    test("does not change before the commit", () => {
        const uptime = empty();
        const { commit } = uptime.stage(DOWN, Number.NaN, START);
        expect(uptime.points("minute", 10, START)).toEqual([]);
        commit();
        expect(uptime.points("minute", 10, START)).toHaveLength(1);
    });

    test("rejects an unknown status", () => {
        expect(() => empty().stage(9, 1, START)).toThrow("Invalid status");
    });

    test("falls back to the last beat when a period has none", () => {
        const uptime = empty();
        for (const ping of [0, 0, 0, 1]) {
            add(uptime, START, UP, ping);
        }
        add(uptime, START, DOWN);
        for (const days of [1, 2, 400]) {
            expect(uptime.stats(START + days * DAY).day).toEqual({ uptime: 0.8, avgPing: 0.25 });
        }
        expect(uptime.stats(START + 400 * DAY).year).toEqual({ uptime: 0.8, avgPing: 0.25 });

        const loaded = new Uptime({ minute: [], hour: [], day: [row(seconds(2023, 8, 12), 1)] });
        expect(loaded.stats(START).day).toEqual({ uptime: 0, avgPing: null });
    });

    test("separates the periods with one check per day", () => {
        const uptime = empty();
        const last = START + 365 * DAY;
        for (let day = 1; day <= 365; day++) {
            add(uptime, START + day * DAY, day % 2 === 1 ? UP : DOWN);
        }
        const stats = uptime.stats(last);
        expect(stats.year.uptime).toBe(183 / 365);
        expect(stats.month.uptime).toBe(15 / 30);
        expect(stats.week.uptime).toBe(4 / 7);
        expect(stats.day.uptime).toBe(1);
    });

    test("continues the stored rows", () => {
        const today = seconds(2023, 8, 12);
        const uptime = new Uptime({
            minute: [],
            hour: [],
            day: [row(today - 86_400, 1, 1), { ...row(today, 3), extras: { maintenance: 4, other: "kept" } }],
        });
        expect(add(uptime, START, MAINTENANCE).buckets.day).toEqual({
            ...row(today, 3),
            extras: { maintenance: 5, other: "kept" },
        });
        expect(uptime.stats(START).year.uptime).toBe(4 / 5);
    });

    test("returns the points of a chart with the newest first and leaves out the empty ones", () => {
        const uptime = empty();
        add(uptime, START, UP, 1);
        add(uptime, START + 2 * HOUR, DOWN);
        add(uptime, START + 5 * HOUR, UP, 2);
        const hours = (count: number) =>
            uptime
                .points("hour", count, START + 5 * HOUR)
                .map(({ timestamp }) => new Date(timestamp * 1000).getUTCHours());
        expect(hours(6)).toEqual([1, 22, 20]);
        expect(hours(5)).toEqual([1, 22]);
        expect(hours(1)).toEqual([1]);
    });

    test.each([
        { unit: "minute", step: MINUTE, kept: 1440 },
        { unit: "hour", step: HOUR, kept: 720 },
        { unit: "day", step: DAY, kept: 365 },
    ] as const)("holds $kept buckets per $unit", ({ unit, step, kept }) => {
        const uptime = empty();
        for (let index = 0; index < kept + 50; index++) {
            add(uptime, START + index * step, UP, 1);
        }
        expect(uptime.points(unit, kept + 50, START + (kept + 49) * step)).toHaveLength(kept);
    });
});
