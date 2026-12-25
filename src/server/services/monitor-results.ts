import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DOWN } from "@/constants";
import { alertDetails } from "@/server/alert-details";
import type { TimezoneServer } from "@/server/alert-details";
import { sentBeat } from "@/server/heartbeat-list";
import type { PlainBeat, PlainMonitor } from "@/server/monitor-record";
import { Realtime } from "@/server/realtime";
import type { RecordedBeat } from "@/server/repositories/heartbeats";
import type { MonitorRepository } from "@/server/repositories/monitors";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import { logModule } from "@/server/services/logging";
import type { Maintenances } from "@/server/services/maintenances";
import { MonitorAlerts } from "@/server/services/monitor-alerts";
import type { AlertNotPrepared } from "@/server/services/monitor-alerts";
import { MonitorStats } from "@/server/services/monitor-stats";
import type { SqliteError } from "@/server/services/sqlite";
import { isAlertStatus, statusChange } from "@/server/status-change";

export interface CheckResult {
    readonly monitor: PlainMonitor;
    readonly beat: Readonly<PlainBeat>;
    /** The result before this one. The first result of a monitor has none. */
    readonly previous: { readonly status: unknown } | undefined;
    /** An alert is repeated also if this many milliseconds of its interval are left. */
    readonly tolerance: number;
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
         * Stores the result and sends the alert that it needs. Returns what is stored, or nothing if the conditions do
         * not allow it. After a stop meanwhile, only the alert of a new status is still sent.
         */
        store(
            beats: BeatsInTurn,
            result: CheckResult,
            conditions?: StoreConditions
        ): Effect.Effect<RecordedBeat | undefined, AlertNotPrepared | SqliteError>;
        /** Shows a stored result on the pages of the owner. A monitor without an owner has none. */
        publish(monitor: PlainMonitor, beat: RecordedBeat): Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/services/MonitorResults") {
    static readonly layerFromServer = (serverOf: () => TimezoneServer) =>
        Layer.effect(
            MonitorResults,
            Effect.gen(function* () {
                const services = yield* Effect.context<Maintenances | MonitorRepository>();
                const { adapter } = yield* Realtime;
                const alerts = yield* MonitorAlerts;
                const stats = yield* MonitorStats;

                return MonitorResults.of({
                    store: Effect.fnUntraced(
                        function* (
                            beats: BeatsInTurn,
                            { monitor, beat, previous, tolerance }: CheckResult,
                            { mayStore, isStopped }: StoreConditions = always
                        ) {
                            const { isImportant, needsAlert } = statusChange(previous, beat.status);
                            const repeat =
                                !needsAlert && beat.status === DOWN
                                    ? yield* alerts.due(monitor.id, beat.time, tolerance)
                                    : noRepeats;
                            if (!(yield* mayStore)) {
                                return undefined;
                            }
                            const { status, time, msg, ping, duration, retries, response } = beat;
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
                            // The stored status hides the change from the next check, so a stop must not drop its alert. A
                            // repeat stays due.
                            if (isAlertStatus(status) && (needsAlert || (repeat.length > 0 && !isStopped()))) {
                                const alert = {
                                    monitorID: monitor.id,
                                    monitorName: monitor.name,
                                    status,
                                    message: msg,
                                    time,
                                    details: Effect.provide(alertDetails(serverOf(), monitor, stored), services),
                                };
                                yield* alerts.send(needsAlert ? alert : { ...alert, repeat });
                            }
                            return stored;
                        },
                        Effect.annotateLogs(logModule("monitor"))
                    ),
                    publish: Effect.fnUntraced(function* ({ id, user_id: owner }: PlainMonitor, beat: RecordedBeat) {
                        if (owner !== null) {
                            adapter.to(owner).emit("heartbeat", sentBeat(beat));
                            yield* stats.publish(owner, id);
                        }
                    }),
                });
            })
        );
}
