import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";

dayjs.extend(utc);
dayjs.extend(timezone);

const { TZ: originalHost } = process.env;
const hour = 3_600_000;
const wallTime = "YYYY-MM-DD HH:mm:ss";

function setHost(zone: string | undefined) {
    if (zone === undefined) {
        delete process.env.TZ;
    } else {
        process.env.TZ = zone;
    }
}

afterEach(() => {
    jest.useRealTimers();
    setHost(originalHost);
});

const pad = (value: number) => String(Math.trunc(value)).padStart(2, "0");
const read = (time: dayjs.Dayjs) => ({
    local: time.format(wallTime),
    offset: time.format("Z"),
    time: time.valueOf(),
});

const readInZone = (time: string, zone: string) => dayjs.tz(time, zone).toISOString();

/** What Intl says a clock in the zone shows. The offset follows from it. */
function expected(formatter: Intl.DateTimeFormat, time: number) {
    const local = formatter.format(time);
    const minutes = (Date.parse(`${local.replace(" ", "T")}Z`) - time) / 60_000;
    const size = Math.abs(minutes);
    return { local, offset: `${minutes < 0 ? "-" : "+"}${pad(size / 60)}:${pad(size % 60)}`, time };
}

// The clock changes of 2026 and 2027 in Warsaw and London (01:00 UTC) and in New York.
const changes = ["2026-10-25T01:00Z", "2026-11-01T06:00Z", "2027-03-14T07:00Z", "2027-03-28T01:00Z"];
const zones = ["UTC", "Asia/Tokyo", "America/New_York", "Europe/Warsaw", "Europe/London", "Asia/Kolkata"];

describe.each(["UTC", "Europe/Warsaw", "Europe/London", "America/New_York"])("on a host in %s", (host) => {
    test.each(zones)("%s has the right offset and wall time around every clock change", (zone) => {
        setHost(host);
        const formatter = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" });
        const times = changes.flatMap((change) =>
            Array.from({ length: 97 }, (_, index) => Date.parse(change) + (index - 48) * (hour / 2))
        );
        expect(times.map((time) => read(dayjs(time).tz(zone)))).toEqual(times.map((time) => expected(formatter, time)));
        // In a repeated hour a wall time has two instants, so only the wall time has to match.
        const locals = times.map((time) => formatter.format(time));
        const parsed = locals.map((local) => dayjs.tz(local, zone));
        expect(parsed.map((time) => time.format(wallTime))).toEqual(locals);
        expect(parsed.map((time) => formatter.format(time.valueOf()))).toEqual(locals);
    });

    test("a zoned time can be changed, compared and converted", () => {
        setHost(host);
        // Warsaw and London skip an hour at 01:00 UTC. Tokyo shows 10:00 then.
        const time = dayjs("2027-03-27T17:30:15.250Z").tz("Asia/Tokyo");
        expect(time.format()).toBe("2027-03-28T02:30:15+09:00");
        expect(time.isUTC()).toBe(false);
        expect(time.toISOString()).toBe("2027-03-27T17:30:15.250Z");
        expect(time.utc().format()).toBe("2027-03-27T17:30:15Z");
        expect(time.local().valueOf()).toBe(time.valueOf());
        expect(time.add(1, "day").format()).toBe("2027-03-29T02:30:15+09:00");
        expect(time.add(8, "hour").format()).toBe("2027-03-28T10:30:15+09:00");
        expect(time.hour(23).toISOString()).toBe("2027-03-28T14:30:15.250Z");
        expect(time.startOf("day").toISOString()).toBe("2027-03-27T15:00:00.000Z");
        expect(time.endOf("month").toISOString()).toBe("2027-03-31T14:59:59.999Z");
        expect(time.diff("2027-03-27T16:30:15.250Z", "minute")).toBe(60);
        expect(time.isSame("2027-03-27T17:30:15.250Z")).toBe(true);
        expect(time.isAfter("2027-03-27T17:30:15.249Z")).toBe(true);
        expect(time.offsetName("long")).toBe("Japan Standard Time");
        expect(time.tz("UTC").format()).toBe("2027-03-27T17:30:15Z");
        expect(time.tz("America/New_York").format()).toBe("2027-03-27T13:30:15-04:00");
    });

    test("a wall time is kept, also when the other zone changes its clock that day", () => {
        setHost(host);
        const local = dayjs.utc("2027-03-28T12:00:00");
        expect(local.tz("Asia/Tokyo", true).format()).toBe("2027-03-28T12:00:00+09:00");
        expect(local.tz("Europe/Warsaw", true).format()).toBe("2027-03-28T12:00:00+02:00");
        expect(dayjs.tz("2027-03-28 02:30", "Europe/Warsaw").toISOString()).toBe("2027-03-28T01:30:00.000Z");
        const midday = dayjs("2027-03-28T10:00:00Z").tz("Europe/Warsaw");
        expect(midday.startOf("day").format()).toBe("2027-03-28T00:00:00+01:00");
    });

    test.each(["2027-01-10T00:00:00Z", "2027-07-01T00:00:00Z", "2027-10-31T00:45:00Z", "2027-10-31T01:15:00Z"])(
        "a wall time in a repeated hour is its first pass when read at %s",
        (now) => {
            setHost(host);
            jest.useFakeTimers({ now: new Date(now) });
            expect(readInZone("2027-10-31 02:30", "Europe/Warsaw")).toBe("2027-10-31T00:30:00.000Z");
            expect(readInZone("2027-10-31 01:59", "Europe/Warsaw")).toBe("2027-10-30T23:59:00.000Z");
            expect(readInZone("2027-10-31 03:00", "Europe/Warsaw")).toBe("2027-10-31T02:00:00.000Z");
            expect(readInZone("2027-11-07 01:30", "America/New_York")).toBe("2027-11-07T05:30:00.000Z");
            expect(readInZone("2027-04-04 01:45", "Australia/Lord_Howe")).toBe("2027-04-03T14:45:00.000Z");
        }
    );

    test("both passes of a repeated hour stay apart", () => {
        setHost(host);
        const passes = ["2027-10-31T00:30:00.000Z", "2027-10-31T01:30:00.000Z"];
        const zoned = passes.map((time) => dayjs(time).tz("Europe/Warsaw"));
        expect(zoned.map((time) => time.format())).toEqual(["2027-10-31T02:30:00+02:00", "2027-10-31T02:30:00+01:00"]);
        expect(zoned.map((time) => time.startOf("hour").toISOString())).toEqual([
            "2027-10-31T00:00:00.000Z",
            "2027-10-31T01:00:00.000Z",
        ]);
        expect(zoned.map((time) => time.add(1, "millisecond").toISOString())).toEqual([
            "2027-10-31T00:30:00.001Z",
            "2027-10-31T01:30:00.001Z",
        ]);
    });
});

test('the text "undefined" is not taken for the zone of the host', () => {
    dayjs().tz();
    expect(() => dayjs().tz("undefined")).toThrow(RangeError);
});

test("invalid input is refused or stays invalid", () => {
    expect(() => dayjs().tz("Mars/Base")).toThrow(RangeError);
    expect(dayjs("nonsense").tz("Asia/Tokyo").isValid()).toBe(false);
    expect(dayjs.tz("nonsense", "Asia/Tokyo").isValid()).toBe(false);
    expect(dayjs.tz("nonsense", "YYYY-MM-DD", "Asia/Tokyo").isValid()).toBe(false);
});
