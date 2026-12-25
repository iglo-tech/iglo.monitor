import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ContractServer, number, record, string, until } from "@/../test/integration-test/contracts/harness";
import type { Client, Fields } from "@/../test/integration-test/contracts/harness";
import { manualMaintenance, monitorPayload } from "@/../test/integration-test/contracts/payloads";
import { FakeClock } from "@/../test/integration-test/source-server/fake-clock";

setDefaultTimeout(60_000);

const DOWN = 0;
const UP = 1;
const PENDING = 2;
const MAINTENANCE = 3;
const ok = { ok: true };
const hook = { name: "hook", type: "webhook", webhookContentType: "json", webhookURL: "http://hook.test/" };

// The clock of this server stands still until a test moves it, so every time here is exact.
const clock = new FakeClock();
let server: ContractServer;
let client: Client;
/** The time of the server. */
let now = clock.start;
/** The start of the test. */
let start: number;
let status: number;
/** What the monitored address waits for before it answers. */
let answer: Promise<unknown>;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin({ env: clock.env }));
    // The first check loads modules before it sets its timer, and the clock must not move before that. The deletion
    // waits for the whole check.
    server.outbound.respond = () => new Response("body");
    const id = await add();
    await until(() => beats(id).length > 0, "the first check of the server");
    expect(await client.request("deleteMonitor", id, false)).toMatchObject(ok);
});

beforeEach(() => {
    start = now;
    status = 200;
    answer = Promise.resolve();
    server.outbound.respond = async () => {
        const code = status;
        await answer;
        return new Response("body", { status: code });
    };
});

afterEach(async () => {
    for (const { id } of server.query("SELECT id FROM monitor")) {
        await client.request("deleteMonitor", id, false);
    }
});

afterAll(async () => {
    await server?.dispose();
    clock[Symbol.dispose]();
});

async function advance(seconds: number) {
    await client.settle();
    now = await clock.advance(seconds);
    await client.settle();
}

async function add(values: Fields = {}) {
    const reply = record(await client.request("add", monitorPayload({ url: "http://target.test/", ...values })));
    expect(reply).toMatchObject(ok);
    return number(reply.monitorID);
}

/** Lets the checks that wait for the monitored address get its answer. */
function hold() {
    const { promise, resolve } = Promise.withResolvers<void>();
    answer = promise;
    return resolve;
}

/** Runs SQL while the server runs. */
function write(sql: string) {
    const database = new Database(server.databasePath, { strict: true });
    database.run("PRAGMA busy_timeout = 5000");
    database.run(sql);
    database.close();
}

/** Seconds from the start of the test to each check with a result, and that result. */
const beats = (id: number) =>
    client
        .since(0, "heartbeat")
        .map(({ args: [beat] }) => record(beat))
        .filter(({ monitorID }) => monitorID === id)
        .map(({ time, status: result }) => [(Date.parse(`${string(time).replace(" ", "T")}Z`) - start) / 1000, result]);

/** Waits for as many results as expected, and then compares them. */
async function expectBeats(id: number, expected: Array<[number, number]>) {
    await until(() => beats(id).length >= expected.length, `${expected.length} results, not ${beats(id).length}`);
    await client.settle();
    expect(beats(id)).toEqual(expected);
}

/** The time so many seconds after the start of the test, as a maintenance takes it. */
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString().slice(0, 19).replace("T", " ");

const countRequests = () => server.outbound.requests.length;

test("a monitor is checked at once and then in its interval", async () => {
    const id = await add({ interval: 60 });
    await expectBeats(id, [[0, UP]]);
    await advance(59.999);
    await expectBeats(id, [[0, UP]]);
    await advance(0.001);
    await expectBeats(id, [
        [0, UP],
        [60, UP],
    ]);
    await advance(60);
    await expectBeats(id, [
        [0, UP],
        [60, UP],
        [120, UP],
    ]);
});

test("the interval counts from the start of a check, however long the check takes", async () => {
    const finish = hold();
    const requests = countRequests();
    const id = await add({ interval: 60, timeout: 50 });
    await until(() => countRequests() > requests, "the first check");
    await advance(25);
    finish();
    await expectBeats(id, [[0, UP]]);
    await advance(35);
    await expectBeats(id, [
        [0, UP],
        [60, UP],
    ]);
});

test("a check that takes longer than the interval is followed by the next at once, never by two together", async () => {
    const finish = hold();
    const requests = countRequests();
    const id = await add({ interval: 20, timeout: 100 });
    await until(() => countRequests() > requests, "the first check");
    await advance(70);
    expect(countRequests()).toBe(requests + 1);
    finish();
    // The two intervals missed meanwhile are not made up for.
    await expectBeats(id, [
        [0, UP],
        [70, UP],
    ]);
    await advance(20);
    await expectBeats(id, [
        [0, UP],
        [70, UP],
        [90, UP],
    ]);
});

test("a failed check is repeated in the retry interval until the monitor is down", async () => {
    status = 500;
    const id = await add({ interval: 60, retryInterval: 20, maxretries: 2 });
    await expectBeats(id, [[0, PENDING]]);
    const expected: Array<[number, number]> = [[0, PENDING]];
    for (const [seconds, time, result] of [
        [20, 20, PENDING],
        [20, 40, DOWN],
        [60, 100, DOWN],
    ]) {
        await advance(seconds);
        expected.push([time, result]);
        await expectBeats(id, expected);
    }
    status = 200;
    await advance(60);
    await expectBeats(id, [...expected, [160, UP]]);
});

test("an answer in between makes a monitor use all of its retries again", async () => {
    status = 500;
    const id = await add({ interval: 60, retryInterval: 20, maxretries: 1 });
    const expected: Array<[number, number]> = [[0, PENDING]];
    await expectBeats(id, expected);
    for (const [code, seconds, time, result] of [
        [200, 20, 20, UP],
        [500, 60, 80, PENDING],
        [500, 20, 100, DOWN],
    ]) {
        status = code;
        await advance(seconds);
        expected.push([time, result]);
        await expectBeats(id, expected);
    }
});

test("a monitor of an old database without a retry interval is repeated in its interval", async () => {
    status = 500;
    const id = await add({ interval: 60, maxretries: 1, active: false });
    write(`UPDATE monitor SET retry_interval = 0 WHERE id = ${id}`);
    expect(await client.request("resumeMonitor", id)).toMatchObject(ok);
    await expectBeats(id, [[0, PENDING]]);
    await advance(59.999);
    await expectBeats(id, [[0, PENDING]]);
    await advance(0.001);
    await expectBeats(id, [
        [0, PENDING],
        [60, DOWN],
    ]);
});

test("an upside-down monitor retries when the address answers, and is up at once when it fails", async () => {
    status = 500;
    const id = await add({ interval: 60, retryInterval: 20, maxretries: 1, upsideDown: true });
    const expected: Array<[number, number]> = [[0, UP]];
    await expectBeats(id, expected);
    for (const [code, seconds, time, result] of [
        [200, 60, 60, PENDING],
        [500, 20, 80, UP],
        [200, 60, 140, PENDING],
        [200, 20, 160, DOWN],
        [500, 60, 220, UP],
    ]) {
        status = code;
        await advance(seconds);
        expected.push([time, result]);
        await expectBeats(id, expected);
    }
});

test("the alert of a monitor that stays down is repeated in its own interval", async () => {
    const alerts: Array<number> = [];
    server.outbound.respond = ({ url }) => {
        if (url === hook.webhookURL) {
            alerts.push((now - start) / 1000);
            return new Response("ok");
        }
        return new Response("body", { status });
    };
    const reply = record(await client.request("addNotification", { ...hook, resendInterval: 2 }, null));
    status = 500;
    const id = await add({ interval: 60, notificationIDList: { [number(reply.id)]: true } });
    const expected: Array<[number, number]> = [[0, DOWN]];
    await expectBeats(id, expected);
    for (const time of [60, 120, 180, 240]) {
        await advance(60);
        expected.push([time, DOWN]);
        await expectBeats(id, expected);
        expect(alerts).toHaveLength(1 + Math.floor(time / 120));
    }
    await client.request("deleteNotification", reply.id);
});

test("a maintenance that starts and ends between checks moves none of them", async () => {
    const id = await add({ interval: 60 });
    await expectBeats(id, [[0, UP]]);
    const maintenance = record(
        await client.request(
            "addMaintenance",
            { ...manualMaintenance, strategy: "single", dateRange: [at(90), at(210)] },
            { monitors: [{ id }] }
        )
    );
    expect(maintenance).toMatchObject(ok);
    const expected: Array<[number, number]> = [[0, UP]];
    for (const [time, result] of [
        [60, UP],
        [120, MAINTENANCE],
        [180, MAINTENANCE],
        [240, UP],
    ]) {
        await advance(60);
        expected.push([time, result]);
        await expectBeats(id, expected);
    }
    await client.request("deleteMaintenance", maintenance.maintenanceID);
});

test("the longest interval is 24 days", async () => {
    const interval = 24 * 24 * 3600;
    const id = await add({ interval });
    await expectBeats(id, [[0, UP]]);
    await advance(interval - 0.001);
    await expectBeats(id, [[0, UP]]);
    await advance(0.001);
    await expectBeats(id, [
        [0, UP],
        [interval, UP],
    ]);
});

test("a check whose result cannot be stored is repeated one interval after the error", async () => {
    write("CREATE TRIGGER refuse BEFORE INSERT ON heartbeat BEGIN SELECT RAISE(ABORT, 'refused by the test'); END");
    status = 500;
    const finish = hold();
    const requests = countRequests();
    const id = await add({ interval: 60, retryInterval: 20, maxretries: 1, timeout: 50 });
    await until(() => countRequests() > requests, "the first check");
    await advance(10);
    finish();
    await until(() => server.output().includes("refused by the test"), "the error");
    write("DROP TRIGGER refuse");
    await advance(59.999);
    await expectBeats(id, []);
    await advance(0.001);
    await until(() => beats(id).length > 0, "the next check");
    expect(beats(id)[0][0]).toBe(70);
});

test.each(["editMonitor", "resumeMonitor"])("%s checks at once, and the old time no longer counts", async (event) => {
    const id = await add({ interval: 60 });
    await expectBeats(id, [[0, UP]]);
    await advance(40);
    const values = monitorPayload({ url: "http://target.test/", interval: 60, id });
    expect(await client.request(event, event === "editMonitor" ? values : id)).toMatchObject(ok);
    const expected: Array<[number, number]> = [
        [0, UP],
        [40, UP],
    ];
    await expectBeats(id, expected);
    await advance(59.999);
    await expectBeats(id, expected);
    await advance(0.001);
    await expectBeats(id, [...expected, [100, UP]]);
});

test("an interval that changes during a check counts from the check that follows the change", async () => {
    const finish = hold();
    const requests = countRequests();
    const id = await add({ interval: 60, timeout: 50 });
    await until(() => countRequests() > requests, "the first check");
    await advance(10);
    const edited = client.request("editMonitor", monitorPayload({ url: "http://target.test/", interval: 25, id }));
    await client.settle();
    finish();
    expect(await edited).toMatchObject(ok);
    await expectBeats(id, [[10, UP]]);
    await advance(24.999);
    await expectBeats(id, [[10, UP]]);
    await advance(0.001);
    const expected: Array<[number, number]> = [
        [10, UP],
        [35, UP],
    ];
    await expectBeats(id, expected);
    await advance(25);
    await expectBeats(id, [...expected, [60, UP]]);
});

test("a paused monitor is not checked, however long it stays paused", async () => {
    const id = await add({ interval: 60 });
    await expectBeats(id, [[0, UP]]);
    expect(await client.request("pauseMonitor", id)).toMatchObject(ok);
    await advance(600);
    await expectBeats(id, [[0, UP]]);
});

const push = async (token: string, query = "") => {
    const response = await fetch(`${server.url}/api/push/${token}${query}`);
    expect(await response.json()).toEqual(ok);
};

/**
 * Returns once the push is on its way to the server, which `advance` then lets work before it moves the clock. The
 * promise of `fetch` tells nothing until the answer, and the request may leave after the clock has moved.
 */
async function sendPush(token: string) {
    const { hostname, port, host } = new URL(server.url);
    const { promise: answered, resolve } = Promise.withResolvers<void>();
    let reply = "";
    const connection = await Bun.connect({
        hostname,
        port: Number(port),
        socket: {
            data: (_socket, bytes) => {
                reply += bytes.toString();
            },
            close: () => resolve(),
        },
    });
    connection.write(`GET /api/push/${token} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    connection.flush();
    return { answered: answered.then(() => expect(reply).toContain('{"ok":true}')) };
}

test("a push monitor that hears nothing goes down after one interval, and is judged again in each", async () => {
    const id = await add({ type: "push", pushToken: "silent", interval: 60 });
    await advance(59.999);
    await expectBeats(id, []);
    await advance(0.001);
    await expectBeats(id, [[60, DOWN]]);
    await advance(60);
    await expectBeats(id, [
        [60, DOWN],
        [120, DOWN],
    ]);
});

test("a push monitor that hears nothing is judged again in the retry interval until it is down", async () => {
    const id = await add({ type: "push", pushToken: "retried", interval: 60, retryInterval: 20, maxretries: 1 });
    await advance(60);
    await expectBeats(id, [[60, PENDING]]);
    await advance(20);
    await expectBeats(id, [
        [60, PENDING],
        [80, DOWN],
    ]);
});

test("a push monitor goes down between one and two seconds after the interval that follows a push", async () => {
    const id = await add({ type: "push", pushToken: "heard", interval: 60 });
    await advance(30);
    await push("heard");
    await expectBeats(id, [[30, UP]]);
    await advance(61);
    await expectBeats(id, [[30, UP]]);
    await advance(1);
    await until(() => beats(id).length > 1, "the missed push");
    const [, [time, result]] = beats(id);
    expect(result).toBe(DOWN);
    expect(time).toBeGreaterThanOrEqual(91);
    expect(time).toBeLessThanOrEqual(92);
});

test("a push that waits for the alert of another one counts when the interval ends meanwhile", async () => {
    const alert = Promise.withResolvers<void>();
    let isAlerting = false;
    server.outbound.respond = async () => {
        isAlerting = true;
        await alert.promise;
        return new Response("ok");
    };
    const { id: hookID } = record(await client.request("addNotification", hook, null));
    const id = await add({
        type: "push",
        pushToken: "busy",
        interval: 60,
        notificationIDList: { [number(hookID)]: true },
    });
    await push("busy");
    await advance(59);
    const down = push("busy", "?status=down");
    await until(() => isAlerting, "the alert");
    const up = await sendPush("busy");
    await advance(2);
    alert.resolve();
    await Promise.all([down, up.answered]);
    await advance(0);
    await expectBeats(id, [
        [0, UP],
        [59, DOWN],
        [61, UP],
    ]);
    await client.request("deleteNotification", hookID);
});

test("a server that starts checks its active monitors one after the other, 300 to 1000 ms apart", async () => {
    const all = [];
    for (let n = 0; n < 5; n++) {
        all.push(await add({ interval: 3600 }));
    }
    for (const id of all) {
        await expectBeats(id, [[0, UP]]);
    }
    const [paused] = all.splice(2, 1);
    const ids = all;
    expect(await client.request("pauseMonitor", paused)).toMatchObject(ok);
    client.close();
    const last = number(server.row("SELECT max(id) AS id FROM heartbeat")?.id);
    const restarted = server.restart();
    await until(() => server.output().includes("Stopping all monitors"), "the shutdown");
    // The server waits two seconds before it closes the database, and may exit before it answers.
    await clock.advance(2).catch(() => {});
    await restarted;
    client = await server.connect();
    await client.login();
    now = clock.start;
    const checks = () =>
        server
            .query("SELECT monitor_id, time FROM heartbeat WHERE id > ? ORDER BY id", last)
            .map(({ monitor_id: id, time }) => ({ id, time: Date.parse(`${string(time).replace(" ", "T")}Z`) }));
    for (const count of ids.keys()) {
        await until(() => checks().length > count, `check ${count + 1} after the start`);
        expect(checks()).toHaveLength(count + 1);
        // Moved in small steps, so that each check gets its result before the next one starts.
        for (let step = 0; step < 10 && count + 1 < ids.length && checks().length === count + 1; step++) {
            await advance(0.1);
            await Bun.sleep(20);
        }
    }
    expect(checks().map(({ id }) => id)).toEqual(ids);
    for (const [index, { time }] of checks().entries()) {
        const wait = index === 0 ? 300 : time - checks()[index - 1].time;
        expect(wait).toBeGreaterThanOrEqual(300);
        expect(wait).toBeLessThanOrEqual(1000);
    }
});
