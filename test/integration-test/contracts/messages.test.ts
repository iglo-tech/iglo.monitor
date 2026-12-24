import { expect, setDefaultTimeout, test } from "bun:test";
import type { openEvents, sessionEvents } from "./events";
import { ContractServer, credentials, until } from "./harness";
import type { Client, Json } from "./harness";
import { LISTENER_FAILED, manualMaintenance, monitorPayload } from "./payloads";

/** What each event sends and stores, whether its IDs are numbers or text, and whether the message has an ID. */

setDefaultTimeout(60_000);

const listenerFailed = { type: "error", message: expect.stringContaining(LISTENER_FAILED) };

const done = (msg: string) => ({ ok: true, msg, msgi18n: true });
const saved = (id: number) => ({ ...done("Saved."), id });

const monitor = monitorPayload({ type: "manual", active: false });
const maintenance = { ...manualMaintenance, active: false };
const notification = { name: "Seeded", type: "webhook" };
const proxy = { protocol: "http", host: "seeded.test", port: 8080, auth: false };
const dockerHost = { name: "Seeded", dockerType: "tcp", dockerDaemon: "tcp://seeded.test:2375" };
const remoteBrowser = { name: "Seeded", url: "ws://seeded.test" };
const tag = { name: "Seeded", color: "#123456" };

type Step = {
    event: keyof typeof sessionEvents;
    args: Array<Json>;
    reply: unknown;
    /** What the server sends to every session of the account before and after the reply. */
    before?: Array<string>;
    after?: Array<string>;
    /** What only the client that asked gets, between the reply and `after`. */
    own?: Array<string>;
    /** What the first check sends to every session. Nothing waits for it, so it arrives on either side of the reply. */
    fromCheck?: Array<string>;
    /** Tables whose rows are different afterwards. */
    changes?: Array<string>;
    /** Runs before the event. */
    prepare?: (server: ContractServer) => void;
};

const checkEvents = ["heartbeat", "avgPing", "uptime", "uptime", "uptime"];
const checkTables = ["heartbeat", "stat_daily", "stat_hourly", "stat_minutely"];

/** Stores four important heartbeats of the monitor, as its checks would. */
const addHeartbeats = (server: ContractServer) =>
    server.execute(
        `INSERT INTO heartbeat (monitor_id, important, status, msg, time) VALUES
            (2, 1, 0, 'First', '2026-01-01 00:00:00'), (2, 1, 1, 'Second', '2026-01-01 00:01:00'),
            (2, 1, 0, 'Third', '2026-01-01 00:02:00'), (2, 1, 1, 'Fourth', '2026-01-01 00:03:00')`
    );

/**
 * In the order in which they run on one server. Each table is empty at the start, so its first row has the ID 1. The
 * steps use the second monitor, so that its ID is not that of a tag or a maintenance.
 * @param one The ID of a first row, as the client sends it
 * @param two The ID of the monitor, as the client sends it
 */
const stepsFor = (one: number | string, two: number | string): Array<Step> => [
    {
        event: "add",
        args: [{ ...monitor, name: "First" }],
        reply: { ...done("successAdded"), monitorID: 1 },
        before: ["updateMonitorIntoList"],
        changes: ["monitor"],
    },
    {
        event: "add",
        args: [monitor],
        reply: { ...done("successAdded"), monitorID: 2 },
        before: ["updateMonitorIntoList"],
        changes: ["monitor"],
    },
    {
        event: "editMonitor",
        args: [{ ...monitor, id: two, name: "Edited" }],
        reply: { ...done("Saved."), monitorID: 2 },
        before: ["updateMonitorIntoList"],
        changes: ["monitor"],
    },
    {
        event: "getMonitor",
        args: [two],
        reply: { ok: true, monitor: expect.objectContaining({ id: 2, name: "Edited" }) },
    },
    { event: "getMonitorList", args: [], reply: { ok: true }, before: ["monitorList"] },
    { event: "getMonitorBeats", args: [two, 24], reply: { ok: true, data: [] } },
    { event: "getMonitorChartData", args: [two, 24], reply: { ok: true, data: [] } },
    { event: "getMonitorScreenshot", args: [two], reply: { ok: false } },
    { event: "monitorImportantHeartbeatListCount", args: [two], prepare: addHeartbeats, reply: { ok: true, count: 4 } },
    {
        event: "monitorImportantHeartbeatListPaged",
        args: [two, 1, 2],
        reply: {
            ok: true,
            data: [
                expect.objectContaining({ monitorID: 2, msg: "Third" }),
                expect.objectContaining({ monitorID: 2, msg: "Second" }),
            ],
        },
    },
    { event: "clearEvents", args: [two], reply: { ok: true }, changes: ["heartbeat"] },
    { event: "clearHeartbeats", args: [two], reply: { ok: true }, before: ["heartbeatList"], changes: ["heartbeat"] },
    { event: "clearStatistics", args: [], reply: { ok: true } },
    {
        event: "setSettings",
        args: [{ keepDataPeriodDays: 30 }, ""],
        reply: done("Saved."),
        own: ["info"],
        after: ["maintenanceList"],
        changes: ["setting"],
    },
    {
        event: "getSettings",
        args: [],
        reply: { ok: true, data: expect.objectContaining({ keepDataPeriodDays: 30 }) },
    },

    { event: "addTag", args: [tag], reply: { ok: true, tag: { ...tag, id: 1 } }, changes: ["tag"] },
    {
        event: "editTag",
        args: [{ ...tag, id: one, name: "Edited" }],
        reply: { ...done("Saved."), tag: { ...tag, id: 1, name: "Edited" } },
        changes: ["tag"],
    },
    {
        event: "addMonitorTag",
        args: [one, two, "value"],
        reply: done("successAdded"),
        before: ["updateMonitorIntoList"],
        changes: ["monitor_tag"],
    },
    {
        event: "editMonitorTag",
        args: [one, two, "edited"],
        reply: done("successEdited"),
        before: ["updateMonitorIntoList"],
        changes: ["monitor_tag"],
    },
    {
        event: "deleteMonitorTag",
        args: [one, two, "edited"],
        reply: done("successDeleted"),
        before: ["updateMonitorIntoList"],
        changes: ["monitor_tag"],
    },
    { event: "deleteTag", args: [one], reply: done("successDeleted"), changes: ["tag"] },

    {
        event: "addMaintenance",
        args: [maintenance, { monitors: [] }],
        reply: { ...done("successAdded"), maintenanceID: 1 },
        after: ["maintenanceList"],
        changes: ["maintenance"],
    },
    {
        event: "editMaintenance",
        args: [{ ...maintenance, id: one, title: "Edited" }, { monitors: [] }],
        reply: { ...done("Saved."), maintenanceID: 1 },
        after: ["maintenanceList"],
        changes: ["maintenance"],
    },
    {
        event: "addMonitorMaintenance",
        // The IDs in the list are the only ones that have to be numbers.
        args: [one, [{ id: 2 }]],
        reply: done("successAdded"),
        changes: ["monitor_maintenance"],
    },
    { event: "getMonitorMaintenance", args: [one], reply: { ok: true, monitors: [{ id: 2 }] } },
    {
        event: "getMaintenance",
        args: [one],
        reply: { ok: true, maintenance: expect.objectContaining({ id: 1, title: "Edited" }) },
    },
    { event: "getMaintenanceList", args: [], reply: { ok: true }, before: ["maintenanceList"] },
    {
        event: "resumeMaintenance",
        args: [one],
        reply: done("successResumed"),
        after: ["maintenanceList"],
        changes: ["maintenance"],
    },
    {
        event: "pauseMaintenance",
        args: [one],
        reply: done("successPaused"),
        after: ["maintenanceList"],
        changes: ["maintenance"],
    },
    {
        event: "deleteMaintenance",
        args: [one],
        reply: done("successDeleted"),
        after: ["maintenanceList"],
        changes: ["maintenance", "monitor_maintenance"],
    },

    {
        event: "addNotification",
        args: [notification, null],
        reply: saved(1),
        before: ["notificationList"],
        changes: ["notification"],
    },
    {
        event: "addNotification",
        args: [{ ...notification, name: "Edited" }, one],
        reply: saved(1),
        before: ["notificationList"],
        changes: ["notification"],
    },
    {
        event: "addNotification",
        args: [{ ...notification, name: "Applied", applyExisting: true }, one],
        reply: saved(1),
        before: ["notificationList", "monitorList"],
        changes: ["monitor_notification", "notification"],
    },
    {
        event: "deleteNotification",
        args: [one],
        reply: done("successDeleted"),
        before: ["notificationList"],
        changes: ["monitor_notification", "notification"],
    },
    { event: "addProxy", args: [proxy, null], reply: saved(1), before: ["proxyList"], changes: ["proxy"] },
    {
        event: "addProxy",
        args: [{ ...proxy, host: "edited.test" }, one],
        reply: saved(1),
        before: ["proxyList"],
        changes: ["proxy"],
    },
    {
        event: "addProxy",
        args: [{ ...proxy, host: "applied.test", applyExisting: true }, one],
        reply: saved(1),
        before: ["proxyList", "monitorList"],
        changes: ["monitor", "proxy"],
    },
    {
        event: "deleteProxy",
        args: [one],
        reply: done("successDeleted"),
        before: ["proxyList", "monitorList"],
        changes: ["monitor", "proxy"],
    },
    {
        event: "addDockerHost",
        args: [dockerHost, null],
        reply: saved(1),
        before: ["dockerHostList"],
        changes: ["docker_host"],
    },
    {
        event: "addDockerHost",
        args: [{ ...dockerHost, name: "Edited" }, one],
        reply: saved(1),
        before: ["dockerHostList"],
        changes: ["docker_host"],
    },
    {
        event: "deleteDockerHost",
        args: [one],
        reply: done("successDeleted"),
        before: ["dockerHostList"],
        changes: ["docker_host"],
    },
    {
        event: "addRemoteBrowser",
        args: [remoteBrowser, null],
        reply: saved(1),
        before: ["remoteBrowserList"],
        changes: ["remote_browser"],
    },
    {
        event: "addRemoteBrowser",
        args: [{ ...remoteBrowser, name: "Edited" }, one],
        reply: saved(1),
        before: ["remoteBrowserList"],
        changes: ["remote_browser"],
    },
    {
        event: "deleteRemoteBrowser",
        args: [one],
        reply: done("successDeleted"),
        before: ["remoteBrowserList"],
        changes: ["remote_browser"],
    },
    {
        event: "addAPIKey",
        args: [{ name: "Seeded", active: true, expires: null }],
        reply: { ...done("successAdded"), key: expect.stringMatching(/^uk1_/), keyID: 1 },
        before: ["apiKeyList"],
        changes: ["api_key"],
    },
    { event: "getAPIKeyList", args: [], reply: { ok: true }, before: ["apiKeyList"] },
    {
        event: "disableAPIKey",
        args: [one],
        reply: done("successDisabled"),
        after: ["apiKeyList"],
        changes: ["api_key"],
    },
    {
        event: "enableAPIKey",
        args: [one],
        reply: done("successEnabled"),
        after: ["apiKeyList"],
        changes: ["api_key"],
    },
    {
        event: "deleteAPIKey",
        args: [one],
        reply: done("successDeleted"),
        after: ["apiKeyList"],
        changes: ["api_key"],
    },

    {
        event: "resumeMonitor",
        args: [two],
        reply: done("successResumed"),
        before: ["updateMonitorIntoList"],
        fromCheck: ["maintenanceList", ...checkEvents],
        changes: ["monitor", ...checkTables],
    },
    {
        event: "pauseMonitor",
        args: [two],
        reply: done("successPaused"),
        before: ["updateMonitorIntoList"],
        changes: ["monitor"],
    },
    {
        event: "deleteMonitor",
        args: [two, false],
        reply: done("successDeleted"),
        after: ["deleteMonitorFromList"],
        changes: ["monitor", ...checkTables],
    },
];

const names = (client: Client, mark: number) => client.since(mark).map(({ event }) => event);

/** The events of the handler in their order, and those of the check in any order. */
function splitEvents(all: Array<string>, fromCheck: Array<string>) {
    const isFromCheck = (event: string) => fromCheck.includes(event);
    return { handler: all.filter((event) => !isFromCheck(event)), check: all.filter(isFromCheck).sort() };
}

// SQLite counts the rows of each table there, so it says nothing of its own.
const tables = ({ sqlite_sequence: _, ...stored }: ReturnType<ContractServer["dump"]>) => stored;

type Tables = ReturnType<typeof tables>;

function changedTables(before: Tables, after: Tables) {
    const old = new Map(Object.entries(before));
    return Object.entries(after)
        .filter(([table, rows]) => !Bun.deepEquals(rows, old.get(table)))
        .map(([table]) => table)
        .sort();
}

async function startWithSessions() {
    const { server, client } = await ContractServer.startWithAdmin();
    const other = await server.connect();
    await other.login();
    return { server, client, other };
}

test.each([
    ["numbers", 1, 2],
    ["text", "1", "2"],
] as const)(
    "IDs sent as %s work the same, and the lists keep their place around the reply",
    async (_name, one, two) => {
        const { server, client, other } = await startWithSessions();
        await server.during(async () => {
            for (const [index, step] of stepsFor(one, two).entries()) {
                const { event, args, reply, before = [], own = [], after = [], fromCheck = [], changes = [] } = step;
                const label = `${index} ${event}`;
                step.prepare?.(server);
                const stored = tables(server.dump());
                const marks = [await client.settle(), await other.settle()] as const;
                const answer = await client.exchange(event, ...args);
                expect<unknown>([label, answer.reply]).toEqual([label, reply]);
                const beforeReply = answer.before.map((sent) => sent.event);
                expect([label, splitEvents(beforeReply, fromCheck).handler]).toEqual([label, before]);

                const sessions: Array<[Client, number, Array<string>]> = [
                    [client, marks[0], [...before, ...own, ...after]],
                    [other, marks[1], [...before, ...after]],
                ];
                for (const [session, mark, expected] of sessions) {
                    const count = expected.length + fromCheck.length;
                    await until(() => names(session, mark).length >= count, `the events of ${label}`);
                    await session.settle();
                    expect([label, splitEvents(names(session, mark), fromCheck)]).toEqual([
                        label,
                        { handler: expected, check: [...fromCheck].sort() },
                    ]);
                }
                expect([label, server.repeatedReplies()]).toEqual([label, []]);
                expect([label, changedTables(stored, tables(server.dump()))]).toEqual([label, [...changes].sort()]);
            }
        });
    }
);

test("a message without an ID does its work, and ends with an error instead of the reply", async () => {
    const { server, client, other } = await startWithSessions();
    await server.during(async () => {
        for (const [index, step] of stepsFor(1, 2).entries()) {
            const { event, args, prepare, before = [], fromCheck = [], changes = [] } = step;
            const label = `${index} ${event}`;
            prepare?.(server);
            const stored = tables(server.dump());
            const sessions = [
                [client, client.mark()],
                [other, other.mark()],
            ] as const;
            client.send(event, ...args);
            await until(() => client.errors.length > 0, `an error for ${label}`);
            for (const [session, mark] of sessions) {
                // The check of a resumed monitor goes on. Nothing else is sent after the reply that failed.
                const count = before.length + fromCheck.length;
                await until(() => names(session, mark).length >= count, `the events of ${label}`);
                await session.settle();
                expect([label, splitEvents(names(session, mark), fromCheck)]).toEqual([
                    label,
                    { handler: before, check: [...fromCheck].sort() },
                ]);
            }
            expect<unknown>([label, client.errors.splice(0)]).toEqual([label, [listenerFailed]]);
            expect([label, changedTables(stored, tables(server.dump()))]).toEqual([label, [...changes].sort()]);
        }
    });
});

test("an open event without an ID does its work too, except a login with a password", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const visitor = await server.connect();
        const fails = async (event: (typeof openEvents)[number], ...args: Array<unknown>) => {
            visitor.send(event, ...args);
            await until(() => visitor.errors.length > 0, `an error for ${event}`);
            expect<unknown>([event, visitor.errors.splice(0)]).toEqual([event, [listenerFailed]]);
        };
        const isLoggedIn = async () => Bun.deepEquals(await visitor.request("getTags"), { ok: true, tags: [] });

        await fails("needSetup");
        await fails("setup", "second", credentials.password);
        expect(server.query("SELECT username FROM user")).toEqual([{ username: credentials.username }]);
        const sessions = () => server.query("SELECT key FROM setting WHERE key LIKE 'session:%'").length;
        const before = sessions();
        visitor.send("login", credentials);
        await visitor.settle();
        expect([await isLoggedIn(), sessions()]).toEqual([false, before]);

        await fails("loginByToken", await client.login());
        expect(await isLoggedIn()).toBe(true);
        visitor.send("logout");
        await visitor.settle();
        expect(await isLoggedIn()).toBe(false);
        expect(sessions()).toBe(before);
    });
});
