import { afterEach, describe, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import timezone from "@/modules/dayjs/plugin/timezone";
import { rescheduleMaintenances } from "@/server/maintenance-schedule";
import { Maintenance } from "@/server/maintenance/maintenance";
import { makeRepositories } from "@/../test/repositories";
import { SQLiteStore } from "@/server/sqlite-store";

dayjs.extend(utc);
dayjs.extend(timezone);

// These tests look at the windows, and not at the stored rows.
const runtime = Object.assign(makeRepositories(new SQLiteStore({ modelMapping: {} })), { runPromise: async () => {} });

let zone = "UTC";
const maintenanceList: Record<number, ReturnType<typeof create>> = {};
const server = {
    maintenanceList,
    maintenanceOperations: new Map<number, Promise<void>>(),
    getTimezone: async () => zone,
    sendMaintenanceListByUserID: async () => ({}),
};

afterEach(() => {
    maintenanceList[1]?.stop();
    delete maintenanceList[1];
    jest.useRealTimers();
});

type Schedule =
    | { strategy: "cron"; cron: string; duration: number }
    | { strategy: "recurring-weekday"; weekdays: string; start_time: string; end_time: string };

const create = (values: Schedule) =>
    Object.assign(new Maintenance(), {
        id: 1,
        user_id: 1,
        active: 1,
        last_start_date: null,
        timezone: "SAME_AS_SERVER",
        modelMeta: {},
        ...values,
    });

async function start(values: Schedule) {
    const maintenance = create(values);
    maintenance.generateCron();
    await maintenance.run(runtime, server, true, true);
    maintenanceList[1] = maintenance;
}

const ways: Array<[string, (now: string, values: Schedule) => Promise<void>]> = [
    [
        "a new timezone",
        async (now, values) => {
            zone = "Asia/Tokyo";
            jest.useFakeTimers({ now: new Date(now) });
            await start(values);
            zone = "Europe/London";
            await rescheduleMaintenances(runtime, server);
        },
    ],
    [
        "a start of the server",
        async (now, values) => {
            zone = "Europe/London";
            jest.useFakeTimers({ now: new Date(now) });
            await start(values);
        },
    ],
];

async function isOpenAt(time: string) {
    jest.advanceTimersByTime(Date.parse(time) - Date.now());
    for (let turn = 0; turn < 100; turn++) {
        await Promise.resolve();
    }
    return await maintenanceList[1].isUnderMaintenance(server);
}

const hours = (count: number) => count * 3600;
const daily: Schedule = { strategy: "cron", cron: "0 10 * * *", duration: hours(1) };
const everyDay = "[0,1,2,3,4,5,6]";
const weekday: Schedule = {
    strategy: "recurring-weekday",
    weekdays: everyDay,
    start_time: "10:00",
    end_time: "11:00",
};

/** London is one hour ahead of UTC from 2027-03-28T01:00Z to 2027-10-31T01:00Z. */
const clockChanges: Array<[string, string, number, Schedule]> = [
    ["cron", "2027-03-28", 9, daily],
    ["cron", "2027-10-31", 10, daily],
    ["recurring-weekday", "2027-03-28", 9, weekday],
    ["recurring-weekday", "2027-10-31", 10, weekday],
];

describe.each(ways)("a window that is open at %s", (_, open) => {
    test("lasts until the last of the overlapping windows ends", async () => {
        await open("2026-12-24T10:30:00Z", { strategy: "cron", cron: "0 9,10 * * *", duration: hours(2) });
        expect(await isOpenAt("2026-12-24T10:30:00Z")).toBe(true);
        expect(await isOpenAt("2026-12-24T11:59:59.999Z")).toBe(true);
        expect(await isOpenAt("2026-12-24T12:00:00Z")).toBe(false);
    });

    test.each([
        ["cron", daily],
        ["recurring-weekday", weekday],
    ])("keeps its end in the last second (%s)", async (_strategy, values) => {
        await open("2026-12-24T10:59:59.500Z", values);
        expect(await isOpenAt("2026-12-24T10:59:59.999Z")).toBe(true);
        expect(await isOpenAt("2026-12-24T11:00:00Z")).toBe(false);
    });

    test.each([
        ["cron", daily],
        ["recurring-weekday", weekday],
    ])("is over at its end (%s)", async (_strategy, values) => {
        await open("2026-12-24T11:00:00Z", values);
        expect(await isOpenAt("2026-12-24T11:00:00Z")).toBe(false);
    });

    test.each([
        ["cron", daily],
        ["recurring-weekday", weekday],
    ])("does not start again if it ends during the checks (%s)", async (_strategy, values) => {
        const { getDateRange } = Maintenance.prototype;
        using _slow = spyOn(Maintenance.prototype, "getDateRange").mockImplementation(async function (
            this: Maintenance,
            host
        ) {
            setSystemTime(new Date("2026-12-24T11:00:00Z"));
            const range: Awaited<ReturnType<typeof getDateRange>> = await getDateRange.call(this, host);
            return range;
        });
        await open("2026-12-24T10:59:59.500Z", values);
        expect(await isOpenAt("2026-12-24T11:00:00Z")).toBe(false);
    });

    test.each(clockChanges)("follows a clock change (%s, %s)", async (_strategy, day, startHour, values) => {
        const opens = Date.parse(`${day}T00:00:00Z`) + hours(startHour) * 1000;
        const at = (minutes: number) => new Date(opens + minutes * 60_000).toISOString();

        await open(at(-20 * 60), values);
        expect(await isOpenAt(at(-1))).toBe(false);
        expect(await isOpenAt(at(0))).toBe(true);
        expect(await isOpenAt(at(59))).toBe(true);
        expect(await isOpenAt(at(60))).toBe(false);
    });

    test.each(clockChanges)(
        "keeps its end on the day of a clock change (%s, %s)",
        async (_strategy, day, startHour, values) => {
            await open(`${day}T${String(startHour).padStart(2, "0")}:30:00Z`, values);
            const ends = Date.parse(`${day}T00:00:00Z`) + hours(startHour + 1) * 1000;
            expect(await isOpenAt(new Date(ends - 1).toISOString())).toBe(true);
            expect(await isOpenAt(new Date(ends).toISOString())).toBe(false);
        }
    );

    test.each([
        ["cron", daily],
        ["recurring-weekday", weekday],
    ])("is open from its first moment (%s)", async (_strategy, values) => {
        await open("2026-12-24T10:00:00Z", values);
        expect(await isOpenAt("2026-12-24T10:00:00Z")).toBe(true);
        expect(await isOpenAt("2026-12-24T11:00:00Z")).toBe(false);
        expect(await isOpenAt("2026-12-25T10:00:00Z")).toBe(true);
        expect(await isOpenAt("2026-12-25T11:00:00Z")).toBe(false);
    });
});

describe("a job that runs late", () => {
    const lateBy = async (values: Schedule, seconds: number) => {
        zone = "UTC";
        jest.useFakeTimers({ now: new Date("2026-12-24T09:00:00Z") });
        await start(values);
        const { job } = maintenanceList[1].modelMeta;
        jest.setSystemTime(new Date(Date.parse("2026-12-24T10:00:00Z") + seconds * 1000));
        await job?.trigger();
        return maintenanceList[1].isUnderMaintenance(server);
    };
    const hourly = { strategy: "cron", cron: "0 10 * * *", duration: 3600 } as const;
    const thursday = {
        strategy: "recurring-weekday",
        weekdays: "[4]",
        start_time: "10:00",
        end_time: "11:00",
    } as const;

    describe.each<[string, Schedule]>([
        ["cron", hourly],
        ["recurring-weekday", thursday],
    ])("of a %s maintenance", (_strategy, values) => {
        test.each([0, 5, 1800])("by %i seconds opens the window until its usual end", async (seconds) => {
            expect(await lateBy(values, seconds)).toBe(true);
            expect(await isOpenAt("2026-12-24T10:59:59Z")).toBe(true);
            expect(await isOpenAt("2026-12-24T11:00:00Z")).toBe(false);
        });

        test.each([3600, 11 * 3600])("by %i seconds opens nothing", async (seconds) => {
            expect(await lateBy(values, seconds)).toBe(false);
        });
    });
});
