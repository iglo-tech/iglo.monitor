import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DOWN } from "@/constants";
import { Realtime } from "@/server/realtime";
import type { NewBeat } from "@/server/repositories/heartbeats";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import { logModule } from "@/server/services/logging";
import { MonitorAlerts } from "@/server/services/monitor-alerts";
import type { AlertNotPrepared, StatusAlert } from "@/server/services/monitor-alerts";
import { MonitorStats } from "@/server/services/monitor-stats";
import type { SqliteError } from "@/server/services/sqlite";
import { statusChange } from "@/server/status-change";

/** The heartbeat model that a check fills in, until #115 replaces it. */
export interface BeatModel extends Omit<NewBeat, "down_count"> {
    id?: number;
    monitor_id: number;
    msg?: string;
    end_time?: string;
    toJSON(): object;
}

export interface ResultMonitor {
    readonly id: number;
    readonly name: string;
    readonly user_id: number;
}

export interface CheckResult {
    readonly monitor: ResultMonitor;
    readonly model: BeatModel;
    /** The result before this one. The first result of a monitor has none. */
    readonly previous: { readonly status: unknown } | undefined;
    /** An alert is repeated also if this many milliseconds of its interval are left. */
    readonly tolerance: number;
    readonly details: StatusAlert["details"];
}

/** Asked while a result is stored, because the monitor can be stopped or paused meanwhile. */
export interface StoreConditions {
    /** Asked right before the result is stored. */
    readonly mayStore: Effect.Effect<boolean, SqliteError>;
    readonly isStopped: () => boolean;
}

const always: StoreConditions = { mayStore: Effect.succeed(true), isStopped: () => false };
const noRepeats: ReadonlyArray<LinkedNotification> = [];

/** What happens with the result of a check or a push, in the turn of its monitor. */
export class MonitorResults extends Context.Service<
    MonitorResults,
    {
        /**
         * Stores the result and sends the alert that it needs. Returns whether it is stored. After a stop meanwhile, only
         * the alert of a new status is still sent.
         */
        store(
            beats: BeatsInTurn,
            result: CheckResult,
            conditions?: StoreConditions
        ): Effect.Effect<boolean, AlertNotPrepared | SqliteError>;
        /** Shows a stored result on the pages of the owner. */
        publish(monitor: ResultMonitor, model: BeatModel): Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/services/MonitorResults") {
    static readonly layer = Layer.effect(
        MonitorResults,
        Effect.gen(function* () {
            const { adapter } = yield* Realtime;
            const alerts = yield* MonitorAlerts;
            const stats = yield* MonitorStats;

            return MonitorResults.of({
                store: Effect.fnUntraced(
                    function* (
                        beats: BeatsInTurn,
                        { monitor, model, previous, tolerance, details }: CheckResult,
                        { mayStore, isStopped }: StoreConditions = always
                    ) {
                        const { isImportant, needsAlert } = statusChange(previous, model.status);
                        model.important = isImportant;
                        const repeat =
                            !needsAlert && model.status === DOWN
                                ? yield* alerts.due(monitor.id, model.time, tolerance)
                                : noRepeats;
                        if (!(yield* mayStore)) {
                            return false;
                        }
                        const { status, time, msg, ping, duration, retries, response } = model;
                        const stored = yield* beats.record({
                            status,
                            time,
                            important: isImportant,
                            msg,
                            ping,
                            duration,
                            down_count: 0,
                            retries,
                            response,
                        });
                        model.id = stored.id;
                        model.end_time = stored.end_time;
                        // The stored status hides the change from the next check, so a stop must not drop its alert. A
                        // repeat stays due.
                        if (needsAlert || (repeat.length > 0 && !isStopped())) {
                            const alert = {
                                monitorID: monitor.id,
                                monitorName: monitor.name,
                                status,
                                message: msg,
                                time,
                                isFirst: previous === undefined,
                                details,
                            };
                            yield* alerts.send(needsAlert ? alert : { ...alert, repeat });
                        }
                        return true;
                    },
                    Effect.annotateLogs(logModule("monitor"))
                ),
                publish: Effect.fnUntraced(function* (monitor: ResultMonitor, model: BeatModel) {
                    adapter.to(monitor.user_id).emit("heartbeat", model.toJSON());
                    yield* stats.publish(monitor.user_id, monitor.id);
                }),
            });
        })
    );
}
