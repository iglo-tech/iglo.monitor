import { afterEach, describe, expect, jest, test } from "bun:test";
import dayjs from "dayjs";
import timezone from "@/modules/dayjs/plugin/timezone";
import utc from "dayjs/plugin/utc";
import { Maintenance } from "@/server/maintenance/maintenance";
import { SQLiteStore } from "@/server/sqlite-store";
import { makeRepositories } from "@/../test/repositories";

dayjs.extend(utc);
dayjs.extend(timezone);

const { TZ: originalHost } = process.env;
// These tests look at the windows, and not at the stored rows.
const runtime = Object.assign(makeRepositories(new SQLiteStore({ modelMapping: {} })), { runPromise: async () => {} });
const server = { getTimezone: async () => "UTC", sendMaintenanceListByUserID: async () => ({}) };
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

type Schedule = {
    interval_day?: number;
    last_start_date?: string;
    timezone?: string;
    start_time?: string;
    end_time?: string;
};

/** Starts a server at `now` with a window from 22:00 to 23:00 UTC every three days, unless `values` differ. */
async function startServer(now: string, values: Schedule = {}) {
    jest.useFakeTimers({ now: new Date(now) });
    const maintenance = new Maintenance();
    current = maintenance;
    Object.assign(maintenance, {
        id: 1,
        user_id: 1,
        active: 1,
        strategy: "recurring-interval",
        interval_day: 3,
        start_date: "2027-01-01 00:00:00",
        timezone: "UTC",
        start_time: "22:00",
        end_time: "23:00",
        ...values,
    });
    maintenance.generateCron();
    await maintenance.run(runtime, server, true, true);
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

const hosts = ["UTC", "Asia/Tokyo", "Europe/Warsaw", "America/New_York", "America/Los_Angeles", "America/Santiago"];

describe.each(hosts)("every three days on a host in %s", (host) => {
    test("a window opens on every third day only", async () => {
        setHost(host);
        const maintenance = await startServer("2027-01-10T21:59:00Z", { end_time: "22:05" });
        const opened: Array<number> = [];
        for (let day = 10; day <= 20; day++) {
            await advanceTo(`2027-01-${day}T22:00:01Z`);
            if ((await maintenance.getStatus(server)) === "under-maintenance") {
                opened.push(day);
            }
            await advanceTo(`2027-01-${day}T22:05:01Z`);
            expect(await maintenance.getStatus(server)).toBe("scheduled");
        }
        expect(opened).toEqual([10, 13, 16, 19]);
    });

    test("the interval holds across a clock change in the zone of the maintenance", async () => {
        setHost(host);
        // Warsaw skips an hour on 28 March: 22:00 is 21:00 UTC before it and 20:00 UTC after it.
        const maintenance = await startServer("2027-03-28T19:59:00Z", {
            timezone: "Europe/Warsaw",
            last_start_date: "2027-03-26 21:00:00",
            end_time: "22:05",
        });
        await advanceTo("2027-03-28T20:00:01Z");
        expect(await maintenance.getStatus(server)).toBe("scheduled");
        await advanceTo("2027-03-29T20:00:01Z");
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
    });
});

const resumed = [
    { now: "19T22:02", interval_day: 3, start_time: "22:00", end_time: "22:05", days: [20, 25], opens: [22, 25] },
    { now: "18T00:02", interval_day: 2, start_time: "00:00", end_time: "00:05", days: [19, 24], opens: [20, 22, 24] },
];

test.each(hosts.flatMap((host) => resumed.map((window) => ({ host, ...window }))))(
    "the interval of $interval_day days counts from a window that a server start resumed on a host in $host",
    async ({ host, now, days: [first = 0, last = 0], opens, ...window }) => {
        setHost(host);
        const maintenance = await startServer(`2027-01-${now}:00Z`, {
            ...window,
            last_start_date: "2027-01-16 22:00:00",
        });
        expect(await maintenance.getStatus(server)).toBe("under-maintenance");
        await advanceTo(`2027-01-${now.slice(0, 2)}T${window.end_time}:01Z`);
        const opened: Array<number> = [];
        for (let day = first; day <= last; day++) {
            await advanceTo(`2027-01-${day}T${window.start_time}:01Z`);
            if ((await maintenance.getStatus(server)) === "under-maintenance") {
                opened.push(day);
            }
            await advanceTo(`2027-01-${day}T${window.end_time}:01Z`);
        }
        expect(opened).toEqual(opens);
    }
);

const slot = (startDate: string, endDate: string) => ({ startDate, endDate });

describe("the slot list and a restart respect the interval", () => {
    const last = { last_start_date: "2027-01-16 22:00:00" };
    const nextSlot = slot("2027-01-19T22:00:00.000Z", "2027-01-19T23:00:00.000Z");
    const night = { start_time: "22:30", end_time: "01:15" };

    test.each([
        ["after a window", "2027-01-16T23:30:00Z", last, "scheduled", [nextSlot]],
        ["during the window hours of a day off", "2027-01-17T22:30:00Z", last, "scheduled", [nextSlot]],
        [
            "in the middle of the window that already ran",
            "2027-01-16T22:30:00Z",
            last,
            "under-maintenance",
            [slot("2027-01-16T22:00:00.000Z", "2027-01-16T23:00:00.000Z"), nextSlot],
        ],
        [
            "in the middle of a due window past midnight",
            "2027-01-20T00:30:00Z",
            { ...night, last_start_date: "2027-01-16 22:30:00" },
            "under-maintenance",
            [
                slot("2027-01-19T22:30:00.000Z", "2027-01-20T01:15:00.000Z"),
                slot("2027-01-22T22:30:00.000Z", "2027-01-23T01:15:00.000Z"),
            ],
        ],
        [
            "with the last window long ago",
            "2027-02-10T12:00:00Z",
            last,
            "scheduled",
            [slot("2027-02-10T22:00:00.000Z", "2027-02-10T23:00:00.000Z")],
        ],
    ])("%s", async (_name, now, values, status, slots) => {
        const maintenance = await startServer(now, values);
        const listed = await maintenance.toJSON(server);
        expect(listed.status).toBe(status);
        const timeslotList: Array<unknown> = listed.timeslotList;
        expect(timeslotList.slice(0, slots.length)).toEqual(slots);
    });
});
