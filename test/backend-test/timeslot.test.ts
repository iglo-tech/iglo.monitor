import { afterEach, describe, expect, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";
import { describeTimeslot } from "@/util/timeslot";

dayjs.extend(utc);
dayjs.extend(timezone);

const { TZ: originalHost } = process.env;
const setHost = (zone: string | undefined) => {
    if (zone === undefined) {
        delete process.env.TZ;
    } else {
        process.env.TZ = zone;
    }
};

afterEach(() => setHost(originalHost));

describe.each(["UTC", "Europe/Warsaw", "America/New_York"])("in a browser in %s", (host) => {
    test.each([
        [
            "a repeating window",
            "Asia/Tokyo",
            ["2027-01-10T13:30:00.000Z", "2027-01-10T16:00:00.000Z"],
            ["2027-01-10 22:30", "2027-01-11 01:00", "UTC+09:00"],
        ],
        [
            "a single window",
            "Asia/Tokyo",
            ["2027-01-10 22:30:00", "2027-01-11 01:00:00"],
            ["2027-01-10 22:30", "2027-01-11 01:00", "UTC+09:00"],
        ],
        [
            "a window after the next clock change",
            "Europe/Warsaw",
            ["2027-07-01T08:00:00.000Z", "2027-07-01T09:00:00.000Z"],
            ["2027-07-01 10:00", "2027-07-01 11:00", "UTC+02:00"],
        ],
        [
            "a window before the next clock change",
            "Europe/Warsaw",
            ["2027-01-10 10:00:00", "2027-01-10 11:00:00"],
            ["2027-01-10 10:00", "2027-01-10 11:00", "UTC+01:00"],
        ],
        [
            "a window across a clock change",
            "Europe/Warsaw",
            ["2027-03-28T00:30:00.000Z", "2027-03-28T02:00:00.000Z"],
            ["2027-03-28 01:30", "2027-03-28 04:00", "UTC+01:00 / UTC+02:00"],
        ],
    ])("%s has the times and the offset of its maintenance", (_name, zone, [startDate, endDate], expected) => {
        setHost(host);
        const { start, end, offset } = describeTimeslot({ startDate, endDate }, zone);
        expect([start, end, offset]).toEqual(expected);
    });
});
