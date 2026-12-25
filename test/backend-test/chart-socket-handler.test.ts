import { afterAll, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { Heartbeats } from "@/server/services/heartbeats";
import { Sqlite } from "@/server/services/sqlite";
import { chartSocketHandler } from "@/server/socket-handlers/chart-socket-handler";

let asked: Array<unknown> = [];
const runtime = ManagedRuntime.make(
    Layer.merge(
        Sqlite.layerFromStore({
            exec: async () => {},
            getAll: async () => [{ id: 7 }],
            transact: () => Promise.reject(new Error("The chart writes nothing")),
        }),
        Layer.mock(Heartbeats, {
            chart: (monitorID, unit, count) =>
                Effect.sync(() => {
                    asked.push([monitorID, count, unit]);
                    return [];
                }),
        })
    )
);

afterAll(() => runtime.dispose());

test("a chart has minutes for up to 24 hours, hours for up to 720, and days for more", async () => {
    asked = [];
    const listeners = new Map<string, (...args: Array<unknown>) => Promise<void>>();
    chartSocketHandler({ userID: 1, on: (event, listener) => listeners.set(event, listener) }, runtime);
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
