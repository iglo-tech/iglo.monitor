import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { DOWN, MAINTENANCE, UP } from "@/constants";
import { countFailure, newBeat } from "@/server/checked-beat";
import type { CheckedBeat, PreviousBeat } from "@/server/checked-beat";
import { CheckError } from "@/server/connection-error";
import { log } from "@/server/logger";
import type { PlainMonitor } from "@/server/monitor-record";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import type { Maintenances } from "@/server/services/maintenances";
import { parseTime } from "@/server/stored-time";

/** Clocks differ, so a push may come this much later than its interval. */
const PUSH_BUFFER_MS = 1000;

dayjs.extend(utc);

/** A failure if the last push is too old, and otherwise the milliseconds until the next look. */
export function checkPush(
    monitor: PlainMonitor,
    model: CheckedBeat,
    previousBeat: PreviousBeat | undefined,
    interval: number
): Result.Result<number, CheckError> {
    log.debug("monitor", `[${monitor.name}] Checking monitor at ${dayjs().format("YYYY-MM-DD HH:mm:ss.SSS")}`);
    if (!previousBeat) {
        model.duration = interval;
        return Result.fail(new CheckError("No heartbeat in the time window"));
    }
    const msSinceLastBeat = dayjs.utc().valueOf() - parseTime(previousBeat.time);
    log.debug("monitor", `[${monitor.name}] msSinceLastBeat = ${msSinceLastBeat}`);

    // If the previous beat was down or pending we use the regular interval or retry interval.
    if (
        previousBeat.status !== (monitor.upside_down ? DOWN : UP) ||
        msSinceLastBeat > interval * 1000 + PUSH_BUFFER_MS
    ) {
        model.duration = Math.round(msSinceLastBeat / 1000);
        return Result.fail(new CheckError("No heartbeat in the time window"));
    }
    const timeout = Math.max(PUSH_BUFFER_MS, interval * 1000 - msSinceLastBeat + PUSH_BUFFER_MS);
    log.debug("monitor", `[${monitor.name}] timeout = ${timeout}`);
    return Result.succeed(timeout);
}

/** Decides again whether a push is missing, because one may have come while the check waited to be stored. */
export const recheckPush = Effect.fnUntraced(function* (
    beats: BeatsInTurn,
    monitor: PlainMonitor,
    run: { previousBeat: PreviousBeat | undefined; retries: number },
    interval: number,
    maintenances: Pick<Maintenances["Service"], "covers">
) {
    const latest = yield* beats.latest;
    run.previousBeat = latest;
    run.retries = Number(latest?.retries ?? 0);
    const model = yield* newBeat(monitor);

    if (yield* maintenances.covers(monitor.id)) {
        model.msg = "Monitor under maintenance";
        model.status = MAINTENANCE;
        run.retries = 0;
    } else {
        if (latest) {
            const msSinceLastBeat = dayjs.utc().valueOf() - parseTime(latest.time);
            if (
                latest.status === (monitor.upside_down ? DOWN : UP) &&
                msSinceLastBeat <= interval * 1000 + PUSH_BUFFER_MS
            ) {
                run.retries = 0;
                return Math.max(PUSH_BUFFER_MS, interval * 1000 - msSinceLastBeat + PUSH_BUFFER_MS);
            }
            model.duration = Math.round(msSinceLastBeat / 1000);
        } else {
            model.duration = interval;
        }
        model.msg = "No heartbeat in the time window";
        if (monitor.upside_down && model.status === UP) {
            run.retries = 0;
        } else {
            countFailure(monitor, run, model);
        }
    }
    model.retries = run.retries;
    return model;
});
