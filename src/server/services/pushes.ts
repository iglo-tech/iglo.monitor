import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { plainMonitor } from "@/server/monitor-config";
import { MonitorRepository } from "@/server/repositories/monitors";
import { IdRow } from "@/server/repositories/stored-table";
import { areGroupsActive } from "@/server/services/active-groups";
import { Heartbeats } from "@/server/services/heartbeats";
import { logModule } from "@/server/services/logging";
import { Maintenances } from "@/server/services/maintenances";
import type { AlertNotPrepared } from "@/server/services/monitor-alerts";
import { MonitorResults } from "@/server/services/monitor-results";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { parseTime, storedTime } from "@/server/stored-time";
import { flipStatus } from "@/util/status";

/** Clocks and the network vary, so an alert is repeated also if this many milliseconds of its interval are left. */
export const PUSH_RESEND_TOLERANCE_MS = 5000;
/** About 3.17 years. */
const MAX_PING_MS = 100_000_000_000;

export class PushRefused extends Schema.TaggedError<PushRefused>()("PushRefused", { message: Schema.String }) {}

export interface Push {
    /** Anything but "up" means down. */
    readonly status: string;
    readonly message: string;
    readonly ping: number | null;
}

type PushError =
    | AlertNotPrepared
    | Effect.Error<ReturnType<Maintenances["Service"]["covers"]>>
    | PushRefused
    | SqliteError;

const notActive = () => new PushRefused({ message: "Monitor not found or not active." });

/** A monitor that reports down stays pending while it has retries left. */
export function countRetries(
    status: number,
    previous: { readonly status: unknown; readonly retries: number } | undefined,
    maxRetries: number
) {
    if (status !== DOWN) {
        return { status, retries: 0 };
    }
    if (previous === undefined) {
        return maxRetries > 0 ? { status: PENDING, retries: 1 } : { status, retries: 0 };
    }
    const hasRetriesLeft = previous.retries < maxRetries;
    if (previous.status === UP && !(maxRetries > 0 && hasRetriesLeft)) {
        return { status, retries: 0 };
    }
    const mayStayPending = previous.status === UP || previous.status === PENDING;
    return { status: mayStayPending && hasRetriesLeft ? PENDING : status, retries: previous.retries + 1 };
}

/** The reports of the monitors that nobody checks, because they tell how they do. */
export class Pushes extends Context.Service<
    Pushes,
    {
        /** Handles the pushes of a monitor one after the other, together with the checks for a missing one. */
        receive(token: string, push: Push): Effect.Effect<void, PushError>;
    }
>()("iglo.monitor/services/Pushes") {
    static readonly layer = Layer.effect(
        Pushes,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const heartbeats = yield* Heartbeats;
            const results = yield* MonitorResults;
            const monitors = yield* MonitorRepository;
            const maintenances = yield* Maintenances;

            const requireActive = (monitorID: number) =>
                Effect.flatMap(areGroupsActive(sqlite, monitorID), (isActive) =>
                    isActive ? Effect.void : Effect.fail(notActive())
                );

            return Pushes.of({
                receive: Effect.fnUntraced(
                    function* (token: string, { status: reported, message, ping }: Push) {
                        if (ping !== null && !(ping >= 0 && ping <= MAX_PING_MS)) {
                            return yield* new PushRefused({
                                message: `Invalid ping value. Must be between 0 and ${MAX_PING_MS} ms.`,
                            });
                        }
                        const [found] = yield* sqlite.getAll(
                            IdRow,
                            "SELECT id FROM monitor WHERE push_token = ? AND active = 1 LIMIT 1",
                            [token]
                        );
                        if (found === undefined) {
                            return yield* notActive();
                        }
                        yield* requireActive(found.id);

                        return yield* heartbeats.exclusively(
                            found.id,
                            Effect.fnUntraced(function* (beats) {
                                // Read again, because it can change while the push waits for its turn.
                                const stored = Option.getOrUndefined(yield* monitors.load(found.id));
                                if (stored?.active !== 1) {
                                    return yield* notActive();
                                }
                                yield* requireActive(stored.id);
                                const monitor = plainMonitor(stored);

                                const latest = yield* beats.latest;
                                const previous = latest && {
                                    status: latest.status,
                                    retries: Number(latest.retries),
                                };
                                const time = storedTime(yield* DateTime.now);
                                const passed = latest && parseTime(time) - parseTime(latest.time);
                                const status = reported === "up" ? UP : DOWN;
                                const outcome = (yield* maintenances.covers(monitor.id))
                                    ? { status: MAINTENANCE, msg: "Monitor under maintenance" }
                                    : {
                                          ...countRetries(
                                              monitor.upside_down ? flipStatus(status) : status,
                                              previous,
                                              monitor.maxretries
                                          ),
                                          msg: message,
                                      };

                                const recorded = yield* results.store(beats, {
                                    monitor,
                                    beat: {
                                        monitor_id: monitor.id,
                                        time,
                                        important: false,
                                        ping,
                                        duration: passed && Math.trunc(passed / 1000),
                                        ...outcome,
                                    },
                                    previous,
                                    tolerance: PUSH_RESEND_TOLERANCE_MS,
                                });
                                if (recorded) {
                                    yield* results.publish(monitor, recorded);
                                }
                            })
                        );
                    },
                    Effect.annotateLogs(logModule("router"))
                ),
            });
        })
    );
}
