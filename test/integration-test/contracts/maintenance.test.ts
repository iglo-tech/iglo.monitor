import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, until } from "./harness";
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
    // A changed status sends the maintenance list too, so wait until the first one has.
    await client.next(0, "heartbeat", isBeat(monitorID, 1));
});

afterAll(() => server?.dispose());
afterEach(async () => {
    // A failed test must not leave a maintenance behind for the next one.
    for (const { id } of server.query("SELECT id FROM maintenance")) {
        await client.request("deleteMaintenance", id);
    }
    expect(server.repeatedReplies()).toEqual([]);
});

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

/** What the server tells a client about the monitor. */
const isUnderMaintenance = async () =>
    record(record(await client.request("getMonitor", monitorID)).monitor).maintenance;

/** Runs an action and returns its reply with the maintenance from the next list event. */
async function fromNextList(id: number, action: () => ReturnType<Client["exchange"]>) {
    const { reply, position } = await action();
    const [list] = await client.next(position, "maintenanceList");
    return { reply, listed: record(list)[id] };
}

const isAnnouncement = ({ event }: { event: string }) => event === "maintenanceList";

function hourAway(hours: number) {
    const moment = new Date(Date.now() + hours * 3_600_000);
    return { hours: moment.getUTCHours(), minutes: moment.getUTCMinutes() };
}

// This comes first: a monitor that enters or leaves maintenance sends the same list at a time of its own.
test("every change is announced after its reply", async () => {
    const created = await client.exchange("addMaintenance", manualMaintenance, { monitors: [] });
    expect(created.before.filter(isAnnouncement)).toEqual([]);
    await client.next(created.position, "maintenanceList");
    const id = number(record(created.reply).maintenanceID);
    const changes: Array<[string, unknown]> = [
        ["editMaintenance", { ...manualMaintenance, id }],
        ["pauseMaintenance", id],
        ["resumeMaintenance", id],
        ["deleteMaintenance", id],
    ];
    for (const [event, value] of changes) {
        const { before, position } = await client.exchange(event, value);
        expect([event, before.filter(isAnnouncement)]).toEqual([event, []]);
        await client.next(position, "maintenanceList");
    }
});

describe("each strategy", () => {
    const range = ["2999-01-01 00:00:00", "2999-02-01 00:00:00"];
    const times = [
        { hours: 22, minutes: 30 },
        { hours: 1, minutes: 15 },
    ];
    const firstDay = { startDate: "2999-01-01T22:30:00.000Z", endDate: "2999-01-02T01:15:00.000Z" };
    const firstFriday = { startDate: "2999-01-04T22:30:00.000Z", endDate: "2999-01-05T01:15:00.000Z" };
    const cronSlot = { startDate: "2999-01-01T03:15:00.000Z", endDate: "2999-01-01T04:45:00.000Z" };
    const cases: Array<[string, Fields, Array<Fields>]> = [
        ["manual", {}, []],
        ["single", { dateRange: range, timezoneOption: "Asia/Tokyo" }, [{ startDate: range[0], endDate: range[1] }]],
        ["cron", { cron: "15 3 1 1 *", durationMinutes: 90, dateRange: [range[0]] }, [cronSlot]],
        ["recurring-interval", { intervalDay: 3, timeRange: times, dateRange: range }, [firstDay]],
        ["recurring-weekday", { weekdays: [1, 5], timeRange: times, dateRange: range }, [firstFriday]],
        [
            "recurring-day-of-month",
            { daysOfMonth: [1, 15, "lastDay1"], timeRange: times, dateRange: range },
            [firstDay],
        ],
    ];

    for (const [strategy, values, timeslotList] of cases) {
        test(`${strategy}: survives add, a list, a restart-safe row and an edit`, async () => {
            const { reply, listed } = await fromNextList(Number.NaN, () =>
                client.exchange(
                    "addMaintenance",
                    { ...manualMaintenance, strategy, ...values },
                    { monitors: [{ id: monitorID }] }
                )
            );
            const id = number(record(reply).maintenanceID);
            expect(listed).toBeUndefined();
            expect(reply).toEqual({ ...added, maintenanceID: id });
            const stored = await get(id);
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
                client.exchange("editMaintenance", { ...stored, title: "Edited", active: false }, { monitors: [] })
            );
            expect(edited.reply).toEqual({ ok: true, msg: "Saved.", msgi18n: true, maintenanceID: id });
            const { timeslotList: _slots, ...fixed } = stored;
            expect(edited.listed).toMatchObject({ ...fixed, title: "Edited", active: false, status: "inactive" });
            expect(await client.request("getMonitorMaintenance", id)).toEqual({ ok: true, monitors: [] });

            const removed = await fromNextList(id, () => client.exchange("deleteMaintenance", id));
            expect(removed).toEqual({ reply: { ok: true, msg: "successDeleted", msgi18n: true }, listed: undefined });
            expect(server.query("SELECT * FROM maintenance")).toEqual([]);
        });
    }

    test("the window that opens with the range of an interval runs", async () => {
        const opened = new Date(Date.now() - 3_600_000);
        opened.setUTCSeconds(0, 0);
        const id = await add({
            strategy: "recurring-interval",
            intervalDay: 3,
            dateRange: [opened.toISOString().slice(0, 16)],
            timeRange: [{ hours: opened.getUTCHours(), minutes: opened.getUTCMinutes() }, hourAway(1)],
        });
        const { status, timeslotList } = await get(id);
        expect(status).toBe("under-maintenance");
        expect(timeslotList).toContainEqual({ startDate: opened.toISOString(), endDate: isoDate });
    });

    test("a window whose range has not begun does not silence alerts", async () => {
        const hook = { name: "Hook", type: "webhook", webhookURL: "https://hook.test/", webhookContentType: "json" };
        const notification = record(await client.request("addNotification", hook, null));
        server.outbound.respond = () => new Response("ok");
        const monitor = record(
            await client.request(
                "add",
                monitorPayload({
                    type: "push",
                    pushToken: "early",
                    interval: 3600,
                    notificationIDList: { [number(notification.id)]: true },
                })
            )
        );
        const id = await add(
            {
                strategy: "recurring-weekday",
                weekdays: [0, 1, 2, 3, 4, 5, 6],
                dateRange: range,
                timeRange: [hourAway(-1), hourAway(1)],
            },
            [{ id: number(monitor.monitorID) }]
        );
        const { status, timeslotList } = await get(id);
        expect(status).toBe("scheduled");
        expect(timeslotList).toEqual([
            { startDate: expect.stringMatching(/^2999-01-01T/), endDate: expect.stringMatching(/^2999-01-0[12]T/) },
        ]);
        await fetch(`${server.url}/api/push/early?status=up`);
        await fetch(`${server.url}/api/push/early?status=down&msg=broken`);
        expect(
            server.query("SELECT status FROM heartbeat WHERE monitor_id = ? ORDER BY id", number(monitor.monitorID))
        ).toEqual([{ status: 1 }, { status: 0 }]);
        expect(server.outbound.requests.map(({ url }) => url)).toEqual(["https://hook.test/"]);
        await client.request("deleteMonitor", monitor.monitorID);
    });

    test("invalid values are refused and not stored", async () => {
        const invalid: Array<[Fields, string]> = [
            [{ title: " " }, "Invalid title"],
            [{ strategy: "sometimes" }, "Invalid strategy"],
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
        expect(await client.request("getMaintenance", 999_999)).toEqual({
            ok: false,
            msg: "maintenanceNotFound",
            msgi18n: true,
        });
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
        expect(await isUnderMaintenance()).toBe(true);

        const paused = await fromNextList(id, () => client.exchange("pauseMaintenance", id));
        expect(paused).toEqual({
            reply: { ok: true, msg: "successPaused", msgi18n: true },
            listed: expect.objectContaining({ active: false, status: "inactive" }),
        });
        expect(await isUnderMaintenance()).toBe(false);
        mark = client.mark();
        await client.next(mark, "heartbeat", isBeat(monitorID, 1));

        const resumed = await fromNextList(id, () => client.exchange("resumeMaintenance", id));
        expect(resumed).toEqual({
            reply: { ok: true, msg: "successResumed", msgi18n: true },
            listed: expect.objectContaining({ active: true, status: "under-maintenance" }),
        });
        mark = client.mark();
        await client.next(mark, "heartbeat", isBeat(monitorID, 3));
        await client.request("deleteMaintenance", id);
    });

    test("of a group also counts for the monitors in it", async () => {
        const group = record(await client.request("add", monitorPayload({ type: "group", interval: 3600 })));
        const groupID = number(group.monitorID);
        const child = record(
            await client.request(
                "add",
                monitorPayload({ type: "manual", manual_status: 1, interval: 3600, parent: groupID })
            )
        );
        const isChildMaintained = async () =>
            record(record(await client.request("getMonitor", child.monitorID)).monitor).maintenance;
        expect(await isChildMaintained()).toBe(false);
        const id = await add({ title: "Group" }, [{ id: groupID }]);
        expect(await isChildMaintained()).toBe(true);
        expect(await isUnderMaintenance()).toBe(false);
        await client.request("deleteMaintenance", id);
        await client.request("deleteMonitor", groupID, true);
    });

    test("an ended maintenance does not count for its monitors", async () => {
        const dateRange = ["2020-01-01 00:00", "2020-01-02 00:00"];
        const id = await add({ strategy: "single", dateRange }, [{ id: monitorID }]);
        expect(await get(id)).toMatchObject({ active: true, status: "ended" });
        expect(await isUnderMaintenance()).toBe(false);
    });

    test("a push during maintenance is stored as maintenance, whatever it reports, and alerts nobody", async () => {
        const hook = { name: "Hook", type: "webhook", webhookURL: "https://hook.test/", webhookContentType: "json" };
        const notification = record(await client.request("addNotification", hook, null));
        server.outbound.respond = () => new Response("ok");
        const monitor = record(
            await client.request(
                "add",
                monitorPayload({
                    type: "push",
                    pushToken: "paused",
                    interval: 3600,
                    notificationIDList: { [number(notification.id)]: true },
                })
            )
        );
        const pushID = number(monitor.monitorID);
        const push = async (query: string) => {
            const mark = client.mark();
            const response = await fetch(`${server.url}/api/push/paused?${query}`);
            expect(await response.json()).toEqual({ ok: true });
            const [beat] = await client.next(mark, "heartbeat", ([sent]) => record(sent).monitorID === pushID);
            const { status, msg, ping, important } = record(beat);
            return { status, msg, ping, important };
        };
        const inMaintenance = { status: 3, msg: "Monitor under maintenance", ping: null };
        server.outbound.requests.length = 0;

        expect(await push("status=up&msg=fine&ping=5")).toEqual({ status: 1, msg: "fine", ping: 5, important: true });
        const id = await add({ title: "Push" }, [{ id: pushID }]);
        expect(await push("status=down&msg=hello")).toEqual({ ...inMaintenance, important: true });
        expect(await push("status=up&msg=hello&ping=7")).toEqual({ ...inMaintenance, ping: 7, important: false });
        expect(await push("")).toEqual({ ...inMaintenance, important: false });
        expect(server.outbound.requests).toEqual([]);
        await client.request("deleteMaintenance", id);
        expect(await push("status=down&msg=broken")).toEqual({ status: 0, msg: "broken", ping: null, important: true });
        expect(server.outbound.requests.map(({ body }) => record(record(JSON.parse(body)).heartbeat).msg)).toEqual([
            "broken",
        ]);

        expect(server.query("SELECT status, msg FROM heartbeat WHERE monitor_id = ? ORDER BY id", pushID)).toEqual([
            { status: 1, msg: "fine" },
            ...[1, 2, 3].map(() => ({ status: 3, msg: "Monitor under maintenance" })),
            { status: 0, msg: "broken" },
        ]);
        const page = record(await client.request("monitorImportantHeartbeatListPaged", pushID, 0, 25));
        expect(page.data).toMatchObject([
            { status: 0, msg: "broken" },
            { status: 3, msg: "Monitor under maintenance" },
            { status: 1, msg: "fine" },
        ]);
        await client.request("deleteMonitor", pushID);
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

const unreadable = (name: string) => ({
    status: "unknown",
    startError: `Invalid ${name} date`,
    timeslotList: [],
});

test("a stored date that nobody can read stops only its own maintenance, until it is edited", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const range = { dateRange: ["2020-01-01 00:00:00", "2999-01-01 00:00:00"] };
        const cron = { ...manualMaintenance, ...range, strategy: "cron", cron: "* * * * *", durationMinutes: 2 };
        const single = { ...manualMaintenance, ...range, strategy: "single" };
        const damaged = [
            ["start_date", cron],
            ["end_date", cron],
            ["start_date", single],
            ["end_date", single],
        ] as const;
        const ids: Array<number> = [];
        const monitorIDs: Array<number> = [];
        for (const values of [...damaged.map(([, value]) => value), single]) {
            const monitor = record(await client.request("add", monitorPayload({ type: "manual", manual_status: 1 })));
            const monitorID = number(monitor.monitorID);
            monitorIDs.push(monitorID);
            const monitors = [{ id: monitorID }];
            const reply = record(await client.request("addMaintenance", values, { monitors }));
            ids.push(number(reply.maintenanceID));
        }
        await server.restart(() => {
            const database = new Database(server.databasePath, { strict: true });
            database.run("DELETE FROM heartbeat");
            for (const [index, [column]] of damaged.entries()) {
                database.run(`UPDATE maintenance SET ${column} = 'not a date' WHERE id = ?`, [ids[index] ?? null]);
            }
            database.close();
        });

        const reader = await server.connect();
        await reader.login();
        const [list] = await reader.next(0, "maintenanceList");
        const listed = ids.map((id) => record(record(list)[id]));
        expect(listed).toMatchObject([
            unreadable("start"),
            unreadable("end"),
            unreadable("start"),
            unreadable("end"),
            { status: "under-maintenance" },
        ]);

        // Its monitor is checked as usual. The one of the readable maintenance is not.
        const latest = "SELECT status FROM heartbeat WHERE monitor_id = ? ORDER BY id DESC";
        const statuses = () => monitorIDs.map((id) => server.row(latest, id)?.status);
        await until(() => !statuses().includes(undefined), "a monitor was not checked after the restart");
        expect(statuses()).toEqual([1, 1, 1, 1, 3]);

        const [first] = ids;
        await reader.request("pauseMaintenance", first);
        expect(await reader.request("resumeMaintenance", first)).toEqual({ ok: false, msg: "Invalid start date" });
        const edited = await reader.exchange("editMaintenance", { ...cron, id: first }, { monitors: [] });
        expect(edited.reply).toMatchObject({ ok: true });
        const [repaired] = await reader.next(edited.position, "maintenanceList");
        expect(record(record(repaired)[number(first)])).not.toHaveProperty("startError");
    });
});
