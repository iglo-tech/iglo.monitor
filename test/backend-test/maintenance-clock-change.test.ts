import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";
import { Maintenance } from "@/server/maintenance/maintenance";
import { SQLiteStore } from "@/server/sqlite-store";
import { makeRepositories } from "@/../test/repositories";
import { checkPattern } from "@/server/maintenance/pattern";

dayjs.extend(utc);
dayjs.extend(timezone);

const { TZ: originalHost } = process.env;
// These tests look at the windows, and not at the stored rows.
const runtime = Object.assign(makeRepositories(new SQLiteStore({ modelMapping: {} })), { runPromise: async () => {} });
const published: Array<number> = [];
const server = {
    getTimezone: async () => "UTC",
    sendMaintenanceListByUserID: async () => {
        published.push(Date.now());
        return {};
    },
};
let current: Maintenance | undefined;

function setHost(zone: string | undefined) {
    if (zone === undefined) {
        delete process.env.TZ;
    } else {
        process.env.TZ = zone;
    }
}

afterEach(() => {
    current?.stop();
    published.length = 0;
    jest.useRealTimers();
    setHost(originalHost);
});

type Schedule =
    | { strategy: "recurring-weekday"; weekdays: string; start_time: string; end_time: string }
    | { strategy: "cron"; cron: string; duration: number }
    | { strategy: "single"; start_date: string; end_date: string };

async function startServer(now: string, values: Schedule) {
    jest.useFakeTimers({ now: new Date(now) });
    const maintenance = new Maintenance();
    current = maintenance;
    Object.assign(maintenance, { id: 1, user_id: 1, active: 1, timezone: "Europe/Warsaw", ...values });
    maintenance.generateCron();
    await maintenance.run(runtime, server, true, true);
    return maintenance;
}

async function advanceTo(time: number) {
    jest.advanceTimersByTime(time - Date.now());
    for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
    }
}

const recurring = { strategy: "recurring-weekday", weekdays: "[0,1,2,3,4,5,6]" } as const;
const windows: Array<[string, Schedule, string, string]> = [
    [
        "before the skipped hour",
        { ...recurring, start_time: "01:30", end_time: "01:45" },
        "2027-03-28T00:30:00Z",
        "2027-03-28T00:45:00Z",
    ],
    [
        "from before the skipped hour until after it",
        { ...recurring, start_time: "01:30", end_time: "03:30" },
        "2027-03-28T00:30:00Z",
        "2027-03-28T01:30:00Z",
    ],
    [
        "that starts in the skipped hour",
        { ...recurring, start_time: "02:30", end_time: "03:30" },
        "2027-03-28T01:00:00Z",
        "2027-03-28T01:30:00Z",
    ],
    [
        "across midnight and the skipped hour",
        { ...recurring, start_time: "23:30", end_time: "03:30" },
        "2027-03-27T22:30:00Z",
        "2027-03-28T01:30:00Z",
    ],
    [
        "of a cron pattern before the skipped hour",
        { strategy: "cron", cron: "30 1 * * *", duration: 900 },
        "2027-03-28T00:30:00Z",
        "2027-03-28T00:45:00Z",
    ],
    [
        "before the repeated hour",
        { ...recurring, start_time: "01:30", end_time: "01:45" },
        "2027-10-30T23:30:00Z",
        "2027-10-30T23:45:00Z",
    ],
    [
        "that starts in the repeated hour",
        { ...recurring, start_time: "02:30", end_time: "03:30" },
        "2027-10-31T00:30:00Z",
        "2027-10-31T02:30:00Z",
    ],
    [
        "across midnight and the repeated hour",
        { ...recurring, start_time: "23:30", end_time: "03:30" },
        "2027-10-30T21:30:00Z",
        "2027-10-31T02:30:00Z",
    ],
];

// The start and end of a single window in Warsaw, and the instants at which it opens and closes.
const singleWindows = [
    ["starts in the skipped hour", "2027-03-28 02:30", "2027-03-28 04:00", "2027-03-28T01:30Z", "2027-03-28T02:00Z"],
    ["ends in the skipped hour", "2027-03-28 01:30", "2027-03-28 02:30", "2027-03-28T00:30Z", "2027-03-28T01:30Z"],
    ["starts in the repeated hour", "2027-10-31 02:30", "2027-10-31 03:30", "2027-10-31T00:30Z", "2027-10-31T02:30Z"],
    ["ends in the repeated hour", "2027-10-30 23:30", "2027-10-31 02:30", "2027-10-30T21:30Z", "2027-10-31T00:30Z"],
    ["is stored with a Z", "2027-01-20T10:00:00Z", "2027-01-20T10:30:00Z", "2027-01-20T09:00Z", "2027-01-20T09:30Z"],
] as const;

describe.each(["UTC", "Europe/London", "Europe/Lisbon", "Europe/Warsaw"])("on a host in %s", (host) => {
    test.each(windows)("a window %s opens and closes on time", async (_name, values, startDate, endDate) => {
        setHost(host);
        const opens = Date.parse(startDate);
        const closes = Date.parse(endDate);
        const maintenance = await startServer(new Date(opens - 20 * 3_600_000).toISOString(), values);
        await advanceTo(opens - 60_000);
        expect(await maintenance.getStatus(server)).toBe("scheduled");
        expect(await maintenance.toJSON(server).then(({ timeslotList }) => timeslotList.at(-1))).toEqual({
            startDate: new Date(opens).toISOString(),
            endDate: new Date(closes).toISOString(),
        });
        await advanceTo(opens + 1000);
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
        await advanceTo(closes - 1000);
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
        await advanceTo(closes + 1000);
        expect(await maintenance.getStatus(server)).toBe("scheduled");
    });

    test.each(singleWindows)(
        "a single window that %s has one status before, in and after it, and is published when that changes",
        async (_name, start_date, end_date, startDate, endDate) => {
            setHost(host);
            const opens = Date.parse(startDate);
            const closes = Date.parse(endDate);
            const maintenance = await startServer("2027-01-10T00:00:00Z", { strategy: "single", start_date, end_date });
            jest.setSystemTime(new Date(opens - 2 * 3_600_000));
            const step = 15 * 60_000;
            for (let time = opens - 4 * step; time <= closes + 6 * step; time += step) {
                const inside = time >= opens && time < closes;
                await advanceTo(time + 1000);
                const expected = inside ? "under-maintenance" : time < opens ? "scheduled" : "ended";
                expect(await maintenance.getStatus(server), new Date(time).toISOString()).toBe(expected);
            }
            expect(published.map((time) => Math.floor(time / 1000) * 1000)).toEqual([opens, closes]);
        }
    );
});

test("a stored pattern that steps from a single value stays valid", async () => {
    const cron = "5/15 * * * *";
    expect(() => checkPattern(cron)).not.toThrow();
    const maintenance = await startServer("2027-01-10T12:00:00Z", { strategy: "cron", cron, duration: 60 });
    expect(await maintenance.toJSON(server).then(({ timeslotList }) => timeslotList.at(-1))).toEqual({
        startDate: "2027-01-10T12:05:00.000Z",
        endDate: "2027-01-10T12:06:00.000Z",
    });
});
