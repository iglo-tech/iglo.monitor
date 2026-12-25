import { afterAll, expect, test } from "bun:test";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Sqlite } from "@/server/services/sqlite";
import { chartSocketHandler } from "@/server/socket-handlers/chart-socket-handler";

const runtime = ManagedRuntime.make(
    Sqlite.layerFromStore({
        exec: async () => {},
        getAll: async () => [{ id: 7 }],
        transact: () => Promise.reject(new Error("The chart writes nothing")),
    })
);

afterAll(() => runtime.dispose());

test("a chart has minutes for up to 24 hours, hours for up to 720, and days for more", async () => {
    const asked: Array<unknown> = [];
    const listeners = new Map<string, (...args: Array<unknown>) => Promise<void>>();
    chartSocketHandler({ userID: 1, on: (event, listener) => listeners.set(event, listener) }, runtime, {
        uptime: {
            get: async (monitorID) => ({
                getDataArray: (count, unit) => {
                    asked.push([monitorID, count, unit]);
                    return [];
                },
            }),
        },
    });
    const replies: Array<unknown> = [];
    for (const period of [1, 24, 25, 720, 721, "720", 8760]) {
        await listeners.get("getMonitorChartData")?.(7, period, (reply: unknown) => replies.push(reply));
    }
    expect(asked).toEqual([
        [7, 60, "minute"],
        [7, 1440, "minute"],
        [7, 25, "hour"],
        [7, 720, "hour"],
        [7, 721 / 24, "day"],
        [7, 720, "hour"],
        [7, 365, "day"],
    ]);
    expect(replies).toEqual(asked.map(() => ({ ok: true, data: [] })));
});
