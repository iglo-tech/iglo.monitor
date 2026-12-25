import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";
import { Maintenance } from "@/server/maintenance/maintenance";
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

afterEach(() => {
    jest.useRealTimers();
    setHost(originalHost);
});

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
            "a single window before the next clock change",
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
    ])("%s has the times and the offset of its maintenance", (name, zone, [startDate, endDate], expected) => {
        setHost(host);
        const strategy = name.startsWith("a single window") ? "single" : "cron";
        const { start, end, offset } = describeTimeslot({ startDate, endDate }, zone, strategy);
        expect([start, end, offset]).toEqual(expected);
    });

    test("a single window stored with a Z is listed at the times at which the server opens and closes it", async () => {
        setHost(host);
        const zone = "Europe/Warsaw";
        const server = { getTimezone: async () => "UTC" };
        const maintenance = Object.assign(new Maintenance(), {
            id: 1,
            active: 1,
            strategy: "single",
            timezone: zone,
            start_date: "2027-01-01T10:00:00Z",
            end_date: "2027-01-01T10:30:00Z",
        });
        const [{ startDate, endDate }] = (await maintenance.toJSON(server)).timeslotList;
        const { start, end } = describeTimeslot(
            { startDate: String(startDate), endDate: String(endDate) },
            zone,
            "single"
        );
        expect([start, end]).toEqual(["2027-01-01 10:00", "2027-01-01 10:30"]);

        const statusAt = (time: string, seconds: number) => {
            jest.useFakeTimers({ now: dayjs.tz(time, zone).add(seconds, "second").toDate() });
            return maintenance.getStatus(server);
        };
        expect(await statusAt(start, -1)).toBe("scheduled");
        expect(await statusAt(start, 1)).toBe("under-maintenance");
        expect(await statusAt(end, -1)).toBe("under-maintenance");
        expect(await statusAt(end, 1)).toBe("ended");
    });
});
