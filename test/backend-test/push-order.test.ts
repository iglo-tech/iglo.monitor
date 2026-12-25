import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { makeAlerts } from "@/../test/alerts";
import { storedTime } from "@/../test/heartbeats";
import { makeMaintenanceGate } from "@/../test/maintenance-gate";
import { answerPush, checksOf } from "@/../test/monitor-checks";
import { DOWN, MAINTENANCE, UP } from "@/constants";
import Monitor from "@/server/model/monitor";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let parts: Parameters<typeof checksOf>[1];
/** The statuses that the alerts and the pages got. */
let alerted: Array<number>;
let shown: Array<unknown>;
let beforeAlert: (status: number) => Promise<void>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { heartbeats, server, store } = handlers;
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, interval, type, push_token, maxretries)
         VALUES (1, 'push', 1, 60, 'push', 'token', 0)`
    );
    alerted = [];
    shown = [];
    beforeAlert = async () => {};
    parts = {
        heartbeats,
        server,
        alerts: {
            ...makeAlerts(store),
            send: async ({ status }) => {
                await beforeAlert(status);
                alerted.push(status);
            },
        },
        io: {
            to: () => ({
                emit: (event, beat) => {
                    if (event === "heartbeat" && typeof beat === "object" && beat !== null && "status" in beat) {
                        shown.push(beat.status);
                    }
                },
            }),
        },
    };
});

afterEach(() => handlers.dispose());

const push = async (query: string) => {
    const reply: { ok: boolean; msg?: string } = await (
        await answerPush(new Request(`http://localhost/api/push/token?${query}`), parts)
    ).json();
    return reply;
};
const statuses = async () => (await handlers.heartbeats.list(1)).map(({ status }) => status);
const check = async () => checksOf(await handlers.store.load("monitor", 1), parts)();
/** Stores a beat that is so old that the next push is overdue. */
const recordOldBeat = () => handlers.heartbeats.record(1, { time: storedTime(Date.now() - 5 * 60_000) });

test("concurrent pushes are published in the order in which they are stored, and a failed one is not", async () => {
    const { heartbeats, store } = handlers;
    await heartbeats.record(1);
    const alertStarted = Promise.withResolvers<void>();
    const alertMayEnd = Promise.withResolvers<void>();
    beforeAlert = async (status) => {
        if (status === DOWN) {
            alertStarted.resolve();
            await alertMayEnd.promise;
        }
    };
    const gate = makeMaintenanceGate();
    const down = gate.run(() => push("status=down"));
    await alertStarted.promise;
    const up = gate.run(() => push("status=up"));
    await Bun.sleep(20);

    expect((await heartbeats.latest(1))?.status).toBe(DOWN);
    expect([alerted, shown]).toEqual([[], []]);
    let isMaintained = false;
    const maintenance = gate.maintain(async () => {
        isMaintained = true;
    });
    await Bun.sleep(0);
    expect(isMaintained).toBe(false);

    alertMayEnd.resolve();
    expect(await Promise.all([down, up])).toEqual([{ ok: true }, { ok: true }]);
    await maintenance;
    expect(isMaintained).toBe(true);
    expect([alerted, shown]).toEqual([
        [DOWN, UP],
        [DOWN, UP],
    ]);
    expect((await heartbeats.latest(1))?.status).toBe(UP);
    expect(await store.getRow("SELECT SUM(up) AS up, SUM(down) AS down FROM stat_daily")).toEqual({ up: 2, down: 1 });

    await store.exec(`CREATE TRIGGER refuse BEFORE INSERT ON stat_daily
                      BEGIN SELECT RAISE(ABORT, 'forced push failure'); END`);
    expect(await push("status=down")).toEqual({
        ok: false,
        msg: "The server could not process the request. See the server log for details.",
    });
    expect([alerted, shown]).toEqual([
        [DOWN, UP],
        [DOWN, UP],
    ]);
    expect((await heartbeats.latest(1))?.status).toBe(UP);
});

test("a check for a missing push looks again if a push arrived meanwhile", async () => {
    await recordOldBeat();
    const checkStarted = Promise.withResolvers<void>();
    const checkMayGoOn = Promise.withResolvers<void>();
    using _maintenance = spyOn(Monitor, "isUnderMaintenance")
        .mockResolvedValue(false)
        .mockImplementationOnce(async () => {
            checkStarted.resolve();
            await checkMayGoOn.promise;
            return false;
        });
    const checking = check();
    await checkStarted.promise;
    expect(await push("status=up&msg=fresh")).toEqual({ ok: true });
    checkMayGoOn.resolve();
    await checking;

    expect(await statuses()).toEqual([UP, UP]);
    expect((await handlers.heartbeats.latest(1))?.msg).toBe("fresh");
    expect([alerted, shown]).toEqual([[], [UP]]);
});

test("a missing push is stored, shown and alerted once", async () => {
    await recordOldBeat();
    await check();
    expect(await statuses()).toEqual([UP, DOWN]);
    expect([alerted, shown]).toEqual([[DOWN], [DOWN]]);
});

test("a missing push under maintenance is not reported as down", async () => {
    await recordOldBeat();
    using _maintenance = spyOn(Monitor, "isUnderMaintenance").mockResolvedValue(true);
    await check();
    expect(await statuses()).toEqual([UP, MAINTENANCE]);
    expect([alerted, shown]).toEqual([[], [MAINTENANCE]]);
});
