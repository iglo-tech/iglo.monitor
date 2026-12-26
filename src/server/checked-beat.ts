import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { DOWN, PENDING } from "@/constants";
import type { PlainBeat, PlainMonitor } from "@/server/monitor-record";
import { storedTime } from "@/server/stored-time";
import { flipStatus } from "@/util/status";

/** The beat that a check fills in. */
export interface CheckedBeat extends PlainBeat {
    msg?: string;
}

/** What the next check needs from the last result. */
export interface PreviousBeat {
    readonly status: unknown;
    readonly time: unknown;
}

export const newBeat = (monitor: PlainMonitor) =>
    Effect.map(DateTime.now, (now): CheckedBeat => ({
        monitor_id: monitor.id,
        time: storedTime(now),
        status: monitor.upside_down ? flipStatus(DOWN) : DOWN,
        important: false,
    }));

/** Counts a failed check. It stays pending while it has retries left. */
export function countFailure(monitor: PlainMonitor, run: { retries: number }, model: CheckedBeat) {
    if (monitor.maxretries > 0 && run.retries < monitor.maxretries) {
        model.status = PENDING;
    }
    // Continue counting retries during DOWN
    run.retries++;
}
