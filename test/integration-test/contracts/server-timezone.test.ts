import { expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { manualMaintenance } from "./payloads";

setDefaultTimeout(60_000);

const TOKYO_OFFSET = 9;

/** The time on a clock, a number of hours from now. */
const clock = (offset: number, hours: number) => new Date(Date.now() + (offset + hours) * 3_600_000).toISOString();

const time = (text: string) => ({ hours: Number(text.slice(11, 13)), minutes: Number(text.slice(14, 16)) });

/** A window of two hours that is open now where the clock has this offset. */
function openAt(offset: number) {
    const [start, end] = [clock(offset, -1), clock(offset, 1)];
    return {
        timezoneOption: "SAME_AS_SERVER",
        dateRange: [null, null],
        timeRange: [time(start), time(end)],
        single: [start.slice(0, 16), end.slice(0, 16)],
        cron: `${time(start).minutes} ${time(start).hours} * * *`,
        durationMinutes: 120,
        weekdays: [0, 1, 2, 3, 4, 5, 6],
        daysOfMonth: Array.from({ length: 31 }, (_, index) => index + 1),
    };
}

function windows(offset: number) {
    const { single, ...window } = openAt(offset);
    return [
        { ...window, strategy: "single", dateRange: single },
        ...["cron", "recurring-interval", "recurring-weekday", "recurring-day-of-month"].map((strategy) => ({
            ...window,
            strategy,
        })),
    ];
}

const events: Array<[string, (client: Client, timezone: string) => Promise<void>]> = [
    [
        "setSettings",
        async (client, serverTimezone) => {
            expect(await client.request("setSettings", { serverTimezone }, "")).toMatchObject({ ok: true });
        },
    ],
    [
        "initServerTimezone",
        async (client, timezone) => {
            const mark = client.mark();
            client.send("initServerTimezone", timezone);
            await client.next(mark, "info");
        },
    ],
];

async function list(client: Client): Promise<Array<Fields>> {
    await client.request("getMaintenanceList");
    return Object.values(record(client.since(0, "maintenanceList").at(-1)?.args[0])).map(record);
}

/** Only this must be the same after a restart. Fields that were never set are left out before it and null after it. */
const schedule = ({ status, startError, timeslotList, timezone, timezoneOffset }: Fields) => ({
    status,
    startError,
    timeslotList,
    timezone,
    timezoneOffset,
});

const statuses = (rows: Array<Fields>) => rows.map(({ status }) => status);

test.concurrent.each(events)("%s moves the maintenances that use the timezone of the server", async (_, change) => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        await change(client, "UTC");
        const add = async (values: Fields) => {
            const reply = await client.request("addMaintenance", { ...manualMaintenance, ...values }, { monitors: [] });
            return number(record(reply).maintenanceID);
        };
        const inUTC = windows(0);
        const inTokyo = windows(TOKYO_OFFSET);
        const own = inUTC.map((values) => ({ ...values, timezoneOption: "UTC" }));
        for (const values of [...inUTC, ...inTokyo, ...own]) {
            await add(values);
        }
        const open = Array.from({ length: 5 }, () => "under-maintenance");
        const waiting = Array.from({ length: 5 }, () => "scheduled");
        const before = await list(client);
        expect(statuses(before)).toEqual([...open, ...waiting, ...open]);

        const mark = client.mark();
        await change(client, "Asia/Tokyo");
        const [announced] = await client.next(mark, "maintenanceList");
        const after = await list(client);
        expect(Object.values(record(announced))).toEqual(after);
        const [, ...stillWaiting] = waiting;
        expect(statuses(after)).toEqual(["ended", ...stillWaiting, ...open, ...open]);
        expect(after.slice(10)).toEqual(before.slice(10));

        await server.restart();
        const reader = await server.connect();
        await reader.login();
        expect((await list(reader)).map(schedule)).toEqual(after.map(schedule));
    });
});

test.concurrent.each([
    ["wins over the setting, and info says so", "Asia/Tokyo", "Asia/Tokyo", true],
    ["is ignored if it is invalid", "Mars/Base", "Europe/Warsaw", false],
])("the timezone of the environment %s", async (_, TZ, serverTimezone, isServerTimezoneFromEnvironment) => {
    const { server, client } = await ContractServer.startWithAdmin({ env: { TZ } });
    await server.during(async () => {
        const mark = client.mark();
        expect(await client.request("setSettings", { serverTimezone: "Europe/Warsaw" }, "")).toMatchObject({
            ok: true,
        });
        const [info] = await client.next(mark, "info");
        expect(info).toMatchObject({ serverTimezone, isServerTimezoneFromEnvironment });
        expect(await client.request("getSettings")).toMatchObject({ data: { serverTimezone: "Europe/Warsaw" } });
    });
});
