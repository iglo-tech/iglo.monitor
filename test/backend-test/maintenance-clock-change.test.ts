import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";
import Maintenance from "@/server/model/maintenance";

dayjs.extend(utc);
dayjs.extend(timezone);

const { TZ: originalHost } = process.env;
const store = { createModel: () => new Maintenance(), saveModel: async () => 1 };
const server = { getTimezone: async () => "UTC", sendMaintenanceListByUserID: async () => {} };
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
    jest.useRealTimers();
    setHost(originalHost);
});

type Schedule =
    | { strategy: "recurring-weekday"; weekdays: string; start_time: string; end_time: string }
    | { strategy: "cron"; cron: string; duration: number };

async function startServer(now: string, values: Schedule) {
    jest.useFakeTimers({ now: new Date(now) });
    const maintenance = new Maintenance();
    current = maintenance;
    Object.assign(maintenance, { id: 1, user_id: 1, active: 1, timezone: "Europe/Warsaw", ...values });
    await maintenance.generateCron();
    await maintenance.run(store, server, true, true);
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

describe.each(["UTC", "Europe/London", "Europe/Lisbon", "Europe/Warsaw"])("on a host in %s", (host) => {
    test.each(windows)("a window %s opens and closes on time", async (_name, values, startDate, endDate) => {
        setHost(host);
        const opens = Date.parse(startDate);
        const closes = Date.parse(endDate);
        const maintenance = await startServer(new Date(opens - 20 * 3_600_000).toISOString(), values);
        await advanceTo(opens - 60_000);
        expect(await maintenance.getStatus(server)).toBe("scheduled");
        expect(await maintenance.getNextTimeslot(server)).toEqual({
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
});

test("a stored pattern that steps from a single value stays valid", async () => {
    const cron = "5/15 * * * *";
    expect(() => Maintenance.validateCron(cron)).not.toThrow();
    const maintenance = await startServer("2027-01-10T12:00:00Z", { strategy: "cron", cron, duration: 60 });
    expect(await maintenance.getNextTimeslot(server)).toEqual({
        startDate: "2027-01-10T12:05:00.000Z",
        endDate: "2027-01-10T12:06:00.000Z",
    });
});
