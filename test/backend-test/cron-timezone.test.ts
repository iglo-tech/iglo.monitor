import { expect, test } from "bun:test";
import { cronTimezone } from "@/util/cron-timezone";

const offsetIn = (timeZone: string) =>
    new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" })
        .formatToParts(new Date("2026-06-01T00:00:00Z"))
        .find(({ type }) => type === "timeZoneName")?.value;

const twoDigits = (value: number) => String(value).padStart(2, "0");
const wholeHours = [
    ...Array.from({ length: 15 }, (_, hours) => `+${twoDigits(hours)}:00`),
    ...Array.from({ length: 13 }, (_, hours) => `-${twoDigits(hours)}:00`),
];

test.each(wholeHours)("the offset %s has a name with the same offset, which cron accepts", (offset) => {
    const name = cronTimezone(offset) ?? "";
    expect(name).toMatch(/^Etc\/GMT[+-]\d+$/);
    expect(offsetIn(name)).toBe(offsetIn(offset));
    const cron = Bun.cron as (schedule: string, handler: () => void, options: { tz: string }) => Bun.CronJob;
    cron("0 0 1 1 *", () => {}, { tz: name }).stop();
});

test("other ways to write an offset, and names", () => {
    expect(["+02", "+0200", "-0500", "Europe/Warsaw", "Etc/GMT-2", "UTC"].map(cronTimezone)).toEqual([
        "Etc/GMT-2",
        "Etc/GMT-2",
        "Etc/GMT+5",
        "Europe/Warsaw",
        "Etc/GMT-2",
        "UTC",
    ]);
});

test("an offset without a name", () => {
    expect(["+05:30", "-0330", "+15:00", "-13:00"].map(cronTimezone)).toEqual([null, null, null, null]);
});
