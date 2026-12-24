import { expect, setDefaultTimeout, test } from "bun:test";
import { sessionEvents } from "./events";
import { ContractServer, credentials, until } from "./harness";
import type { Fields } from "./harness";
import { LISTENER_FAILED } from "./payloads";

/** Events whose arguments are missing or refer to nothing. */

setDefaultTimeout(60_000);

const listenerFailed = { type: "error", message: expect.stringContaining(LISTENER_FAILED) };

const refused = (msg: unknown) => ({ ok: false, msg });

/** Text that the engine or SQLite made. Only that a request is refused is settled, not these words. */
const engineError: unknown = expect.stringMatching(/is not an object|Cannot destructure|datatype mismatch/);

const notLoaded = { ok: false, msg: "maintenanceNotFound", msgi18n: true };
const noMonitor = refused("You do not own this monitor.");
const noMonitorID = refused("Invalid monitor ID.");
const noForm = refused("The form must be an object");
const noMaintenance = refused("Maintenance not found");
const noKey = refused("You do not own this API key.");
const wrongType = refused("Wrong data type?");

interface Answer {
    ok: boolean;
    msg?: unknown;
    msgi18n?: boolean;
    count?: number;
    meta?: Fields;
}

/** The answer to an event if each of its arguments is `null`. */
const answersToNull = {
    addAPIKey: refused(engineError),
    addDockerHost: noForm,
    addMaintenance: refused("Invalid maintenance"),
    addMonitorMaintenance: noMaintenance,
    addMonitorTag: noMonitor,
    addNotification: noForm,
    addProxy: refused(
        'Unsupported proxy protocol "undefined". Supported protocols are http, https, socks, socks5, socks5h, socks4.'
    ),
    addRemoteBrowser: noForm,
    addTag: refused(engineError),
    changePassword: { ...refused(engineError), msgi18n: false },
    checkDomain: { ...refused(engineError), msgi18n: false, meta: {} },
    clearEvents: noMonitor,
    clearHeartbeats: noMonitorID,
    deleteAPIKey: noKey,
    deleteDockerHost: refused("docker host not found"),
    deleteMaintenance: noMaintenance,
    deleteMonitor: noMonitorID,
    deleteMonitorTag: noMonitor,
    deleteNotification: refused("notification not found"),
    deleteProxy: refused("proxy not found"),
    deleteRemoteBrowser: refused("Remote Browser not found"),
    deleteTag: { ok: false, msg: "tagNotFound", msgi18n: true },
    disable2FA: wrongType,
    disableAPIKey: noKey,
    editMaintenance: noMaintenance,
    editMonitor: noMonitorID,
    editMonitorTag: noMonitor,
    editTag: refused(engineError),
    enableAPIKey: noKey,
    getMaintenance: notLoaded,
    getMonitor: { ok: false, msg: "monitorNotFound", msgi18n: true },
    getMonitorBeats: refused("Invalid period."),
    getMonitorChartData: refused("Invalid period."),
    getMonitorMaintenance: noMaintenance,
    getMonitorScreenshot: { ok: false },
    getPushExample: refused("Unknown push example."),
    monitorImportantHeartbeatListCount: { ok: true, count: 0 },
    monitorImportantHeartbeatListPaged: refused(engineError),
    pauseMaintenance: noMaintenance,
    pauseMonitor: noMonitorID,
    prepare2FA: wrongType,
    resumeMaintenance: noMaintenance,
    resumeMonitor: noMonitorID,
    save2FA: wrongType,
    setSettings: refused(engineError),
    verifyToken: wrongType,
} satisfies Partial<Record<keyof typeof sessionEvents, Answer>>;

test("null or no arguments change nothing", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        const stored = server.dump();
        for (const [event, answer] of Object.entries(answersToNull)) {
            const args = Object.entries(sessionEvents).find(([name]) => name === event)?.[1].args ?? [];
            const reply = await client.request(event, ...args.map(() => null));
            expect<unknown>([event, reply]).toEqual([event, answer]);
        }
        // This one has no reply, because its error comes while it handles another error.
        const failed = client.track("add", null);
        await until(() => failed.length > 0, "an error for add");
        expect<unknown>(failed.map(({ envelope }) => envelope)).toEqual([{ type: "error", message: engineError }]);
        expect(server.dump()).toEqual(stored);

        // Without arguments an event has no reply. Issue #114 defines two of the events later.
        const withoutReply = Object.keys(answersToNull).filter(
            (event) => event !== "addDockerHost" && event !== "addNotification"
        );
        for (const event of ["add", ...withoutReply]) {
            const replies = client.track(event);
            await until(() => replies.length > 0, `an error for ${event}`);
            expect<unknown>([event, replies.map(({ envelope }) => envelope)]).toEqual([event, [listenerFailed]]);
        }
        await client.settle();
        expect(server.dump()).toEqual(stored);
        expect(server.repeatedReplies()).toEqual([]);
    });
});

test("null or no arguments neither log in nor create an account", async () => {
    const server = await ContractServer.start();
    await server.during(async () => {
        const stored = server.dump();
        const visitor = await server.connect();
        const check = async () => {
            expect<unknown>(await visitor.request("setup", null, null)).toEqual({
                ...refused("Invalid username"),
                msgi18n: false,
            });
            expect(await visitor.request("loginByToken", null)).toEqual({
                ok: false,
                msg: "authInvalidToken",
                msgi18n: true,
            });
            for (const event of ["setup", "loginByToken"]) {
                const replies = visitor.track(event);
                await until(() => replies.length > 0, `an error for ${event}`);
                expect<unknown>([event, replies.map(({ envelope }) => envelope)]).toEqual([event, [listenerFailed]]);
            }
            const silent = [visitor.track("login"), visitor.track("login", null)];
            await visitor.settle();
            expect(silent).toEqual([[], []]);
            expect<unknown>(await visitor.request("getTags")).toEqual(refused("You are not logged in."));
            expect(server.repeatedReplies()).toEqual([]);
        };
        await check();
        expect(server.dump()).toEqual(stored);

        const owner = await server.connect();
        expect(await owner.request("setup", credentials.username, credentials.password)).toMatchObject({ ok: true });
        const withAccount = server.dump();
        await check();
        expect(server.dump()).toEqual(withAccount);
    });
});

test("clearing a monitor that does not exist is refused", async () => {
    const { server, client } = await ContractServer.startWithAdmin();
    await server.during(async () => {
        for (const id of [1, "1", 0, -1, 1.5, "none", ""]) {
            const isMonitorID = id === 1 || id === "1";
            expect<unknown>([id, await client.request("clearEvents", id)]).toEqual([id, noMonitor]);
            expect<unknown>([id, await client.request("clearHeartbeats", id)]).toEqual([
                id,
                isMonitorID ? noMonitor : noMonitorID,
            ]);
        }
        await client.settle();
        expect(client.since(0, "heartbeatList")).toEqual([]);
        expect(server.repeatedReplies()).toEqual([]);
    });
});
