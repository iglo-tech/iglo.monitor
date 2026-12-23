import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record } from "./harness";
import type { Client, Fields } from "./harness";
import { manualMaintenance, monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
let monitorID: number;

const added = { ok: true, msg: "successAdded", msgi18n: true };
const isoDate = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/);

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
    const reply = record(
        await client.request("add", monitorPayload({ type: "manual", manual_status: 1, interval: 1 }))
    );
    monitorID = number(reply.monitorID);
});

afterAll(() => server?.dispose());
afterEach(() => expect(server.repeatedReplies()).toEqual([]));

async function add(values: Fields, monitors: Array<{ id: number }> = []) {
    const reply = record(await client.request("addMaintenance", { ...manualMaintenance, ...values }, { monitors }));
    expect(reply).toEqual({ ...added, maintenanceID: expect.any(Number) });
    return number(reply.maintenanceID);
}

async function get(id: number) {
    const reply = record(await client.request("getMaintenance", id));
    expect(reply).toEqual({ ok: true, maintenance: expect.any(Object) });
    return record(reply.maintenance);
}

const isBeat =
    (id: number, status: number) =>
    ([beat]: Array<unknown>) =>
        record(beat).monitorID === id && record(beat).status === status;

async function fromNextList<T>(id: number, action: () => Promise<T>) {
    const mark = client.mark();
    const reply = await action();
    const [list] = await client.next(mark, "maintenanceList");
    return { reply, listed: record(list)[id] };
}

describe("each strategy", () => {
    const slot = { startDate: isoDate, endDate: isoDate };
    const range = ["2999-01-01 00:00:00", "2999-02-01 00:00:00"];
    const times = [
        { hours: 22, minutes: 30 },
        { hours: 1, minutes: 15 },
    ];
    const cases: Array<[string, Fields, Array<Fields>]> = [
        ["manual", {}, []],
        ["single", { dateRange: range, timezoneOption: "Asia/Tokyo" }, [{ startDate: range[0], endDate: range[1] }]],
        ["cron", { cron: "15 3 1 1 *", durationMinutes: 90, dateRange: [range[0]] }, [slot]],
        ["recurring-interval", { intervalDay: 3, timeRange: times, dateRange: range }, [slot]],
        ["recurring-weekday", { weekdays: [1, 5], timeRange: times, dateRange: range }, [slot]],
        ["recurring-day-of-month", { daysOfMonth: [1, 15, "lastDay1"], timeRange: times, dateRange: range }, [slot]],
    ];

    for (const [strategy, values, timeslotList] of cases) {
        test(`${strategy}: survives add, a list, a restart-safe row and an edit`, async () => {
            const { reply, listed } = await fromNextList(Number.NaN, () =>
                client.request(
                    "addMaintenance",
                    { ...manualMaintenance, strategy, ...values },
                    { monitors: [{ id: monitorID }] }
                )
            );
            const id = number(record(reply).maintenanceID);
            expect(listed).toBeUndefined();
            expect(reply).toEqual({ ...added, maintenanceID: id });
            const stored = await get(id);
            // The next slots move with the clock, and are checked apart from the fixed fields.
            expect(stored.timeslotList).toEqual(timeslotList);
            expect(stored).toMatchSnapshot({ id: expect.any(Number), timeslotList: expect.any(Array) }, "payload");
            expect(server.query("SELECT * FROM maintenance WHERE id = ?", id)).toMatchSnapshot(
                [{ id: expect.any(Number) }],
                "row"
            );
            expect(await client.request("getMonitorMaintenance", id)).toEqual({
                ok: true,
                monitors: [{ id: monitorID }],
            });

            const edited = await fromNextList(id, () =>
                client.request("editMaintenance", { ...stored, title: "Edited", active: false }, { monitors: [] })
            );
            expect(edited.reply).toEqual({ ok: true, msg: "Saved.", msgi18n: true, maintenanceID: id });
            const { timeslotList: _slots, ...fixed } = stored;
            expect(edited.listed).toMatchObject({ ...fixed, title: "Edited", active: false, status: "inactive" });
            expect(await client.request("getMonitorMaintenance", id)).toEqual({ ok: true, monitors: [] });

            const removed = await fromNextList(id, () => client.request("deleteMaintenance", id));
            expect(removed).toEqual({ reply: { ok: true, msg: "successDeleted", msgi18n: true }, listed: undefined });
            expect(server.query("SELECT * FROM maintenance")).toEqual([]);
        });
    }

    test("invalid values are refused and not stored", async () => {
        const invalid: Array<[Fields, string]> = [
            [{ title: " " }, "Invalid title"],
            [{ strategy: "sometimes" }, "Invalid maintenance"],
            [{ timezoneOption: "Mars/Base" }, "Invalid timezone"],
            [{ strategy: "single", dateRange: [null, null] }, "Invalid start date"],
            [{ strategy: "single", dateRange: [range[1], range[0]] }, "End date must be after start date"],
            [{ strategy: "recurring-interval", intervalDay: 0 }, "Invalid interval"],
            [{ strategy: "recurring-weekday", weekdays: [] }, "Invalid weekdays"],
            [{ strategy: "recurring-day-of-month", daysOfMonth: [] }, "Invalid days of month"],
            [{ strategy: "recurring-weekday", weekdays: [7] }, "Invalid weekdays"],
            [{ strategy: "recurring-day-of-month", daysOfMonth: [32] }, "Invalid days of month"],
            [{ strategy: "cron", durationMinutes: 0 }, "Invalid duration"],
        ];
        for (const [values, msg] of invalid) {
            const payload = { ...manualMaintenance, ...values };
            expect([values, await client.request("addMaintenance", payload, { monitors: [] })]).toEqual([
                values,
                { ok: false, msg },
            ]);
        }
        expect(
            await client.request("addMaintenance", { ...manualMaintenance }, { monitors: [{ id: 999_999 }] })
        ).toEqual({ ok: false, msg: "Relation not found" });
        expect(await client.request("getMaintenance", 999_999)).toEqual({ ok: false, msg: "Maintenance not found" });
        expect(server.query("SELECT * FROM maintenance")).toEqual([]);
    });
});

describe("a running maintenance", () => {
    test("puts its monitors under maintenance until it is paused", async () => {
        const id = await add({ title: "Manual" });
        expect(await client.request("getMaintenanceList")).toEqual({ ok: true });
        let mark = client.mark();
        expect(await client.request("addMonitorMaintenance", id, [{ id: monitorID }])).toEqual(added);
        await client.next(mark, "heartbeat", isBeat(monitorID, 3));
        expect(record(record(await client.request("getMonitor", monitorID)).monitor).maintenance).toBe(true);

        const paused = await fromNextList(id, () => client.request("pauseMaintenance", id));
        expect(paused).toEqual({
            reply: { ok: true, msg: "successPaused", msgi18n: true },
            listed: expect.objectContaining({ active: false, status: "inactive" }),
        });
        mark = client.mark();
        await client.next(mark, "heartbeat", isBeat(monitorID, 1));

        const resumed = await fromNextList(id, () => client.request("resumeMaintenance", id));
        expect(resumed).toEqual({
            reply: { ok: true, msg: "successResumed", msgi18n: true },
            listed: expect.objectContaining({ active: true, status: "under-maintenance" }),
        });
        mark = client.mark();
        await client.next(mark, "heartbeat", isBeat(monitorID, 3));
        await client.request("deleteMaintenance", id);
    });

    test("a push during maintenance is stored as maintenance, whatever status it reports", async () => {
        const monitor = record(
            await client.request("add", monitorPayload({ type: "push", pushToken: "paused", interval: 3600 }))
        );
        const id = await add({ title: "Push" }, [{ id: number(monitor.monitorID) }]);
        expect(await (await fetch(`${server.url}/api/push/paused?status=down&msg=hello`)).json()).toEqual({ ok: true });
        expect(server.row("SELECT status, msg FROM heartbeat WHERE monitor_id = ?", number(monitor.monitorID))).toEqual(
            {
                status: 3,
                // Bug #246: the fix makes this "Monitor under maintenance".
                msg: "hello",
            }
        );
        await client.request("deleteMaintenance", id);
        await client.request("deleteMonitor", monitor.monitorID);
    });

    test("cron windows open and close on their own on a running server", async () => {
        const id = await add({ title: "Live cron", strategy: "cron", cron: "*/5 * * * * *", durationMinutes: 1 }, [
            { id: monitorID },
        ]);
        // The API takes whole minutes. A two-second window every five seconds shows both transitions quickly.
        await server.restart(() => {
            const database = new Database(server.databasePath);
            database.run("UPDATE maintenance SET duration = 2 WHERE id = ?", [id]);
            database.close();
        });
        client = await server.connect();
        await client.login();
        const hasStatus = (status: string) => (args: Array<unknown>) => record(record(args[0])[id]).status === status;

        // No request is sent from here on: the server must announce each change itself.
        const mark = client.mark();
        await client.next(mark, "maintenanceList", hasStatus("under-maintenance"));
        const opened = client.mark();
        await client.next(opened, "heartbeat", isBeat(monitorID, 3));
        await client.next(opened, "maintenanceList", hasStatus("scheduled"));
        const closed = client.mark();
        await client.next(closed, "heartbeat", isBeat(monitorID, 1));
        await client.next(closed, "maintenanceList", hasStatus("under-maintenance"));

        const lastStart = server.row("SELECT last_start_date FROM maintenance WHERE id = ?", id)?.last_start_date;
        expect(lastStart).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d[05]$/);
        await client.request("deleteMaintenance", id);
    });
});
