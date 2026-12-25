import type { spyOn as spy } from "bun:test";
import Heartbeat from "@/server/model/heartbeat";
import Monitor from "@/server/model/monitor";
import type { CheckedMonitor } from "@/server/monitor-check";
import type { MonitorValues } from "@/server/monitor-record";
import type { MonitorModel } from "@/server/services/monitor-runner";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { SQLiteStore } from "@/server/sqlite-store";

/** The monitors that a check gets, for all tests in one place, because the models behind them go (#115). */
export type TestMonitor = Monitor & CheckedMonitor & MonitorModel;

const models = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });

const isMonitor = (model: unknown): model is TestMonitor =>
    typeof model === "object" && model !== null && "normalizeRuntimeConfig" in model;

function requireMonitor(model: unknown) {
    if (!isMonitor(model)) {
        throw new TypeError("This monitor was not loaded from a store with models");
    }
    return model;
}

/** A stored monitor. */
export const loadMonitor = async (store: Pick<SQLiteStore, "load">, monitorID: number) =>
    requireMonitor(await store.load("monitor", monitorID));

/** A monitor from the columns of a row, without a database. */
export const monitorFromRow = (row: MonitorValues = {}) => requireMonitor(models.hydrateModel("monitor", row));

/** A monitor with these properties. */
export const newMonitor = <Values extends object>(values: Values) => Object.assign(new Monitor(), values);

/** Whether a monitor is in maintenance, as a check asks it. */
export const isUnderMaintenance = (...args: Parameters<typeof Monitor.isUnderMaintenance>) =>
    Monitor.isUnderMaintenance(...args);

/** Replaces the answer to that question. The caller passes `spyOn`, so that this file needs no test runner. */
export const spyOnMaintenance = (spyOn: typeof spy) => spyOn(Monitor, "isUnderMaintenance");

/** The text of a stored response. Fails if it is not a string. */
export async function decodeResponse(response: unknown) {
    const text: unknown = await Heartbeat.decodeResponseValue(response);
    if (typeof text !== "string") {
        throw new TypeError("The stored response was not decoded to a string");
    }
    return text;
}
