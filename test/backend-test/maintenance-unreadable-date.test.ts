import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";
import { Maintenance } from "@/server/maintenance/maintenance";
import { SQLiteStore } from "@/server/sqlite-store";
import { makeRepositories } from "@/../test/repositories";

dayjs.extend(utc);
dayjs.extend(timezone);

// These tests look at the windows, and not at the stored rows.
const runtime = Object.assign(makeRepositories(new SQLiteStore({ modelMapping: {} })), { runPromise: async () => {} });
const server = { getTimezone: async () => "UTC", sendMaintenanceListByUserID: async () => ({}) };
const range = { start_date: "2027-01-01 00:00:00", end_date: "2027-02-01 00:00:00" };
const recurring = { start_time: "10:00", end_time: "14:00" };
let current: Maintenance | undefined;

afterEach(() => {
    current?.stop();
    jest.useRealTimers();
});

/** A stored maintenance whose window is open now, if its dates are readable. */
function load(values: Record<string, string | number | null>) {
    jest.useFakeTimers({ now: new Date("2027-01-10T12:00:00Z") });
    const maintenance = new Maintenance();
    current = maintenance;
    return Object.assign(maintenance, { id: 1, user_id: 1, active: 1, timezone: "Asia/Tokyo", ...range, ...values });
}

const scheduled = [
    ["single", {}],
    ["cron", { cron: "0 * * * *", duration: 3600 }],
    ["recurring-interval", { ...recurring, interval_day: 1 }],
    ["recurring-weekday", { ...recurring, weekdays: "[0,1,2,3,4,5,6]" }],
    ["recurring-day-of-month", { ...recurring, days_of_month: "[10]" }],
] as const;

describe.each(scheduled)("%s with a stored date that nobody can read", (strategy, values) => {
    test.each([
        ["start", { start_date: "not a date" }],
        ["end", { end_date: "31.01.2027" }],
    ])("the %s date: does not run, and says why", async (name, date) => {
        const maintenance = load({ strategy, ...values, ...date });
        expect(await maintenance.run(runtime, server, false, true)).toBe(false);
        expect(await maintenance.isUnderMaintenance(server)).toBe(false);
        const json = await maintenance.toJSON(server);
        expect(json).toMatchObject({
            status: "unknown",
            startError: `Invalid ${name} date`,
            timeslotList: [],
        });
        expect(jest.getTimerCount()).toBe(0);
        const refusal = await maintenance.run(runtime, server, true).catch(String);
        expect(refusal).toBe(`Error: Invalid ${name} date`);
    });

    test("is inactive when it is paused", async () => {
        const maintenance = load({ strategy, ...values, active: 0, start_date: "not a date" });
        expect(await maintenance.run(runtime, server, true)).toBe(false);
        const json = await maintenance.toJSON(server);
        expect(json).toMatchObject({ status: "inactive", timeslotList: [] });
        expect(json).not.toHaveProperty("startError");
    });
});

test.each(["start", "end"])("a single window without its %s date does not run either", async (name) => {
    const maintenance = load({ strategy: "single", [`${name}_date`]: null });
    expect(await maintenance.run(runtime, server, false, true)).toBe(false);
    expect(await maintenance.toJSON(server)).toMatchObject({
        status: "unknown",
        startError: `Invalid ${name} date`,
        timeslotList: [],
    });
});

test("a manual maintenance does not use its dates", async () => {
    const maintenance = load({ strategy: "manual", start_date: "not a date", end_date: "not a date" });
    await maintenance.run(runtime, server, true);
    const json = await maintenance.toJSON(server);
    expect(json).toMatchObject({ status: "under-maintenance" });
    expect(json).not.toHaveProperty("startError");
});
