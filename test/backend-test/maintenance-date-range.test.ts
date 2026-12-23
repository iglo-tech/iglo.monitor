import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import Maintenance from "@/server/model/maintenance";

dayjs.extend(utc);
dayjs.extend(timezone);

const store = { createModel: () => new Maintenance(), saveModel: async () => 1 };
const server = { getTimezone: async () => "UTC", sendMaintenanceListByUserID: async () => {} };
let current: Maintenance | undefined;

type Schedule = {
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

/** Runs a recurring interval maintenance on a server whose clock shows `now`. */
async function runInterval(now: string, values: Schedule) {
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
    await maintenance.generateCron();
    await maintenance.run(store, server, true);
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
            "2027-03-28T01:30:00.000Z",
            "2027-03-28T02:30:00.000Z",
        ],
        [
            "a day whose window falls into the repeated hour",
            { ...warsawGap, start_date: "2027-10-31 00:00:00" },
            "2027-10-31T01:30:00.000Z",
            "2027-10-31T02:30:00.000Z",
        ],
    ])("is the first slot: %s", async (_name, values, startDate, endDate) => {
        const maintenance = await runInterval("2027-01-01T00:00:00Z", values);
        expect(await maintenance.toJSON(server)).toHaveProperty("timeslotList", [{ startDate, endDate }]);
    });

    test("opens on time, and the next one follows after the interval", async () => {
        const maintenance = await runInterval("2027-01-10T12:00:00Z", {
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
        const maintenance = await runInterval("2027-01-10T22:29:00Z", {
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
        const maintenance = await runInterval("2027-01-11T01:00:00Z", { start_date: "2027-01-10 00:00:00" });
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
        await advanceTo("2027-01-11T01:15:01Z");
        expect(await maintenance.getStatus(server)).toBe("scheduled");
    });
});
