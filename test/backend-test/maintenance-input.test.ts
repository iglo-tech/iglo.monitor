import { describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { readMaintenanceInput } from "@/server/maintenance/input";

const read = (sent: unknown) => Effect.runSync(readMaintenanceInput(sent));
const time = (hours: unknown, minutes: unknown) => ({ hours, minutes });
const input = {
    title: "Window",
    description: "",
    strategy: "recurring-weekday",
    active: true,
    intervalDay: 1,
    timezoneOption: "UTC",
    dateRange: [null, null],
    timeRange: [time(10, 0), time(11, 0)],
    weekdays: [1],
    daysOfMonth: [1],
    durationMinutes: 60,
    cron: "0 10 * * *",
};

describe("a schedule is refused", () => {
    test.each([
        ["Invalid maintenance time", { timeRange: [time(24, 0), time(11, 0)] }],
        ["Invalid maintenance time", { timeRange: [time(10, 0), time(11, 60)] }],
        ["Invalid maintenance time", { timeRange: [time("10", 0), time(11, 0)] }],
        ["Invalid maintenance time", { timeRange: [time(10, 0)] }],
        ["Invalid duration", { timeRange: [time(10, 0), time(10, 0)] }],
        ["Invalid interval", { strategy: "recurring-interval", intervalDay: 0 }],
        ["Invalid interval", { strategy: "recurring-interval", intervalDay: 3651 }],
        ["Invalid interval", { strategy: "recurring-interval", intervalDay: 1.5 }],
        ["Invalid weekdays", { weekdays: [1, 7] }],
        ["Invalid days of month", { strategy: "recurring-day-of-month", daysOfMonth: [0] }],
        ["Invalid days of month", { strategy: "recurring-day-of-month", daysOfMonth: ["lastDay2"] }],
        ["Invalid duration", { strategy: "cron", durationMinutes: 1441 }],
    ])("with %p for %j", (message, values) => {
        expect(() => read({ ...input, ...values })).toThrow(message);
    });
});

test("the limits themselves are accepted", () => {
    const longest = { ...input, strategy: "recurring-interval", intervalDay: 3650 };
    expect(read(longest)).toMatchObject({ interval_day: 3650, cron: "0 10  * * *", duration: 3600 });
    const lastDays = { ...input, strategy: "recurring-day-of-month", daysOfMonth: [31, 1, "lastDay1"] };
    expect(read(lastDays)).toMatchObject({ cron: "0 10 1,31,L * *" });
    const night = { ...input, weekdays: [6, 0], timeRange: [time(23, 59), time(0, 0)] };
    expect(read(night)).toMatchObject({ cron: "59 23 * * 0,6", duration: 60 });
});
