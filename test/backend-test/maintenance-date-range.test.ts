import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import { Maintenance } from "@/server/maintenance/maintenance";
import { SQLiteStore } from "@/server/sqlite-store";
import { makeRepositories } from "@/../test/repositories";

dayjs.extend(utc);
dayjs.extend(timezone);

// These tests look at the windows, and not at the stored rows.
const runtime = Object.assign(makeRepositories(new SQLiteStore({ modelMapping: {} })), { runPromise: async () => {} });
const server = { getTimezone: async () => "UTC", sendMaintenanceListByUserID: async () => ({}) };
let current: Maintenance | undefined;

type Schedule = {
    strategy?: string;
    weekdays?: string;
    days_of_month?: string;
    cron?: string;
    duration?: number;
    end_date?: string;
    timezone?: string;
    start_date?: string;
    start_time?: string;
    end_time?: string;
    interval_day?: number;
    last_start_date?: string;
};

afterEach(() => {
    current?.stop();
    jest.useRealTimers();
});

/** Runs a maintenance, by default a daily interval, on a server whose clock shows `now`. */
async function runMaintenance(now: string, values: Schedule) {
    jest.useFakeTimers({ now: new Date(now) });
    const maintenance = new Maintenance();
    current = maintenance;
    Object.assign(maintenance, {
        id: 1,
        user_id: 1,
        active: 1,
        strategy: "recurring-interval",
        interval_day: 1,
        timezone: "UTC",
        start_time: "22:30",
        end_time: "01:15",
        ...values,
    });
    maintenance.generateCron();
    await maintenance.run(runtime, server, true);
    return maintenance;
}

/** Skips most of a long wait: Croner checks the clock every 30 seconds. No window may be open then. */
async function advanceTo(time: string) {
    if (Date.parse(time) - Date.now() > 12 * 3_600_000) {
        jest.setSystemTime(new Date(Date.parse(time) - 60_000));
    }
    jest.advanceTimersByTime(Date.parse(time) - Date.now());
    for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
    }
}

describe("the first window of a recurring interval", () => {
    const warsawGap = { timezone: "Europe/Warsaw", start_time: "02:30", end_time: "03:30" };
    test.each([
        ["UTC", { start_date: "2027-01-10 00:00:00" }, "2027-01-10T22:30:00.000Z", "2027-01-11T01:15:00.000Z"],
        [
            "a zone ahead of the host",
            { start_date: "2027-01-10 00:00:00", timezone: "Asia/Tokyo" },
            "2027-01-10T13:30:00.000Z",
            "2027-01-10T16:15:00.000Z",
        ],
        [
            "a zone behind the host",
            { start_date: "2027-01-10 00:00:00", timezone: "America/New_York" },
            "2027-01-11T03:30:00.000Z",
            "2027-01-11T06:15:00.000Z",
        ],
        [
            "a range that begins with the window",
            { start_date: "2027-01-10T22:30" },
            "2027-01-10T22:30:00.000Z",
            "2027-01-11T01:15:00.000Z",
        ],
        [
            "a range that begins after the window of its first day opened",
            { start_date: "2027-01-10T22:31" },
            "2027-01-11T22:30:00.000Z",
            "2027-01-12T01:15:00.000Z",
        ],
        [
            "a day whose window falls into the skipped hour",
            { ...warsawGap, start_date: "2027-03-28 00:00:00" },
            "2027-03-28T01:00:00.000Z",
            "2027-03-28T01:30:00.000Z",
        ],
        [
            "a day whose window falls into the repeated hour",
            { ...warsawGap, start_date: "2027-10-31 00:00:00" },
            "2027-10-31T00:30:00.000Z",
            "2027-10-31T02:30:00.000Z",
        ],
    ])("is the first slot: %s", async (_name, values, startDate, endDate) => {
        const maintenance = await runMaintenance("2027-01-01T00:00:00Z", values);
        expect(await maintenance.toJSON(server)).toHaveProperty("timeslotList", [{ startDate, endDate }]);
    });

    test("opens on time, and the next one follows after the interval", async () => {
        const maintenance = await runMaintenance("2027-01-10T12:00:00Z", {
            start_date: "2027-01-10 00:00:00",
            timezone: "Asia/Tokyo",
            interval_day: 3,
        });
        const statuses: Array<[string, string]> = [
            ["2027-01-10T13:29:59Z", "scheduled"],
            ["2027-01-10T13:30:01Z", "under-maintenance"],
            ["2027-01-10T16:14:59Z", "under-maintenance"],
            ["2027-01-10T16:15:01Z", "scheduled"],
            ["2027-01-11T14:00:00Z", "scheduled"],
            ["2027-01-12T14:00:00Z", "scheduled"],
            ["2027-01-13T14:00:00Z", "under-maintenance"],
        ];
        for (const [time, status] of statuses) {
            await advanceTo(time);
            expect(await maintenance.getStatus(server), time).toBe(status);
        }
    });

    test("waits for the interval when the maintenance ran shortly before the range", async () => {
        const maintenance = await runMaintenance("2027-01-10T22:29:00Z", {
            start_date: "2027-01-10 00:00:00",
            interval_day: 3,
            last_start_date: "2027-01-08 22:30:00",
        });
        expect(await maintenance.toJSON(server)).toHaveProperty("timeslotList", [
            { startDate: "2027-01-11T22:30:00.000Z", endDate: "2027-01-12T01:15:00.000Z" },
        ]);
        await advanceTo("2027-01-10T22:30:01Z");
        expect(await maintenance.getStatus(server)).toBe("scheduled");
        await advanceTo("2027-01-11T22:30:01Z");
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
    });

    test("is running when the server starts in the middle of it, past midnight", async () => {
        const maintenance = await runMaintenance("2027-01-11T01:00:00Z", { start_date: "2027-01-10 00:00:00" });
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
        await advanceTo("2027-01-11T01:15:01Z");
        expect(await maintenance.getStatus(server)).toBe("scheduled");
    });
});

/** The daily window from 22:30 to 01:15 UTC. */
const windowOf = (day: string, nextDay: string) => ({
    startDate: `2027-${day}T22:30:00.000Z`,
    endDate: `2027-${nextDay}T01:15:00.000Z`,
});

test("a stored window that ends at its start time still lasts a day", async () => {
    const maintenance = await runMaintenance("2027-01-10T10:30:00Z", {
        strategy: "recurring-weekday",
        weekdays: "[0]",
        start_time: "10:00",
        end_time: "10:00",
    });
    expect(await maintenance.getStatus(server)).toBe("under-maintenance");
    const { timeslotList }: { timeslotList: Array<unknown> } = await maintenance.toJSON(server);
    expect(timeslotList[0]).toEqual({ startDate: "2027-01-10T10:00:00.000Z", endDate: "2027-01-11T10:00:00.000Z" });
});

describe("a window that ends in the hour that the clock skips", () => {
    const { TZ: originalHost } = process.env;

    afterEach(() => {
        if (originalHost === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = originalHost;
        }
    });

    test.each(["UTC", "Europe/Warsaw", "Europe/London", "Europe/Lisbon", "America/New_York"])(
        "closes that night after a restart on a host in %s",
        async (host) => {
            process.env.TZ = host;
            const maintenance = await runMaintenance("2027-03-28T00:45:00Z", {
                timezone: "Europe/Warsaw",
                start_time: "01:30",
                end_time: "02:30",
            });
            expect(await maintenance.getStatus(server)).toBe("under-maintenance");
            await advanceTo("2027-03-28T01:30:01Z");
            expect(await maintenance.getStatus(server)).toBe("scheduled");
        }
    );
});

describe("the slot list stays inside the date range", () => {
    const everyDay = { strategy: "recurring-weekday", weekdays: "[0,1,2,3,4,5,6]" };
    const cron = { strategy: "cron", cron: "30 22 * * *", duration: 9900 };
    const january = { start_date: "2027-01-10 00:00:00", end_date: "2027-01-20 00:00:00" };
    const tokyo = { startDate: "2027-01-10T13:30:00.000Z", endDate: "2027-01-10T16:15:00.000Z" };
    const midWindow = "2027-01-05T23:00:00Z";
    const cases: Array<[string, string, Schedule, Array<{ startDate: string; endDate: string }>]> = [
        ["weekdays, before the range", midWindow, { ...everyDay, ...january }, [windowOf("01-10", "01-11")]],
        ["cron, before the range", midWindow, { ...cron, ...january }, [windowOf("01-10", "01-11")]],
        [
            "days of the month, before the range",
            midWindow,
            { ...january, strategy: "recurring-day-of-month", days_of_month: "[5,6,15]" },
            [windowOf("01-15", "01-16")],
        ],
        ["interval, before the range", midWindow, january, [windowOf("01-10", "01-11")]],
        [
            "another time zone, before the range",
            "2027-01-05T14:00:00Z",
            { ...everyDay, ...january, timezone: "Asia/Tokyo" },
            [tokyo],
        ],
        [
            "a range that begins on the day of a clock change",
            midWindow,
            {
                ...everyDay,
                start_date: "2027-03-28 00:00:00",
                timezone: "Europe/Warsaw",
                start_time: "02:30",
                end_time: "03:30",
            },
            [{ startDate: "2027-03-28T01:00:00.000Z", endDate: "2027-03-28T01:30:00.000Z" }],
        ],
        [
            "a range that begins with a window",
            midWindow,
            { ...everyDay, start_date: "2027-01-10T22:30" },
            [windowOf("01-10", "01-11")],
        ],
        [
            "inside the range",
            midWindow,
            { ...everyDay, start_date: "2027-01-01 00:00:00" },
            [windowOf("01-05", "01-06"), windowOf("01-06", "01-07")],
        ],
        [
            "a range that begins and ends in the middle of the open window",
            midWindow,
            { ...everyDay, start_date: "2027-01-05T22:45", end_date: "2027-01-06T00:30" },
            [{ startDate: "2027-01-05T22:45:00.000Z", endDate: "2027-01-06T00:30:00.000Z" }],
        ],
        [
            "a range that ends in the middle of the next window",
            "2027-01-05T12:00:00Z",
            { ...cron, end_date: "2027-01-06T00:30" },
            [{ startDate: "2027-01-05T22:30:00.000Z", endDate: "2027-01-06T00:30:00.000Z" }],
        ],
        [
            "a range that ends when the next window begins",
            "2027-01-05T12:00:00Z",
            { ...everyDay, end_date: "2027-01-05T22:30" },
            [],
        ],
    ];

    test.each(cases)("%s", async (_name, now, values, slots) => {
        const maintenance = await runMaintenance(now, values);
        expect(await maintenance.toJSON(server)).toHaveProperty("timeslotList", slots);
    });

    test("is empty once the range has ended on a running server", async () => {
        const maintenance = await runMaintenance(midWindow, { ...everyDay, end_date: "2027-01-06T00:30" });
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
        await advanceTo("2027-01-06T00:30:01Z");
        expect(await maintenance.toJSON(server)).toMatchObject({ status: "ended", timeslotList: [] });
    });

    test("a range that begins now, in the middle of a window, still silences the rest of it", async () => {
        const maintenance = await runMaintenance(midWindow, { ...everyDay, start_date: "2027-01-05T23:00" });
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
    });

    test("a server that starts just before the range ends keeps the maintenance until the end", async () => {
        const maintenance = await runMaintenance("2027-01-05T23:00:00.500Z", {
            ...everyDay,
            end_date: "2027-01-05T23:01",
        });
        await advanceTo("2027-01-05T23:00:59.900Z");
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
    });

    test("a window that opened before the range began is not listed as running", async () => {
        const maintenance = await runMaintenance("2027-01-05T12:00:00Z", {
            ...everyDay,
            start_date: "2027-01-05T22:45",
        });
        await advanceTo("2027-01-05T22:31:00Z");
        await advanceTo("2027-01-05T23:00:00Z");
        expect(await maintenance.toJSON(server)).toMatchObject({
            status: "scheduled",
            timeslotList: [windowOf("01-06", "01-07")],
        });
    });
});
