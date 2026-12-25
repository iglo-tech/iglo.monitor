import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { IdRow } from "@/server/repositories/stored-table";
import { areGroupsActive } from "@/server/services/active-groups";
import { errorMessage } from "@/server/services/error-message";
import { Heartbeats } from "@/server/services/heartbeats";
import { logModule } from "@/server/services/logging";
import type { AlertNotPrepared, StatusAlert } from "@/server/services/monitor-alerts";
import { MonitorResults } from "@/server/services/monitor-results";
import type { BeatModel, ResultMonitor } from "@/server/services/monitor-results";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { parseTime, storedTime } from "@/server/stored-time";
import { flipStatus } from "@/util/status";

/** Clocks and the network vary, so an alert is repeated also if this many milliseconds of its interval are left. */
export const PUSH_RESEND_TOLERANCE_MS = 5000;
/** About 3.17 years. */
const MAX_PING_MS = 100_000_000_000;

export class PushRefused extends Schema.TaggedError<PushRefused>()("PushRefused", { message: Schema.String }) {}

class PushFailed extends Schema.TaggedError<PushFailed>()("PushFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

export interface Push {
    /** Anything but "up" means down. */
    readonly status: string;
    readonly message: string;
    readonly ping: number | null;
}

export interface PushMonitor extends ResultMonitor {
    readonly maxretries: number;
    isUpsideDown(): boolean;
    /** Puts the stored numbers in range. */
    normalizeRuntimeConfig(): void;
}

/** The parts of a push that the models still provide (#115). */
export interface LegacyPushes<Monitor extends PushMonitor, Beat extends BeatModel> {
    /** Null if the monitor is paused or deleted. */
    findActive(monitorID: number): Promise<Monitor | null>;
    isUnderMaintenance(monitorID: number): Promise<boolean>;
    newBeat(): Beat;
    details(monitor: Monitor, model: Beat): StatusAlert["details"];
}

type PushError = AlertNotPrepared | PushFailed | PushRefused | SqliteError;

const notActive = () => new PushRefused({ message: "Monitor not found or not active." });

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({ try: evaluate, catch: (cause) => new PushFailed({ message: errorMessage(cause), cause }) });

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
    static readonly layerFromModels = <Monitor extends PushMonitor, Beat extends BeatModel>(
        models: LegacyPushes<Monitor, Beat>
    ) =>
        Layer.effect(
            Pushes,
            Effect.gen(function* () {
                const sqlite = yield* Sqlite;
                const heartbeats = yield* Heartbeats;
                const results = yield* MonitorResults;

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
                                    const monitor = yield* attempt(() => models.findActive(found.id));
                                    if (monitor === null) {
                                        return yield* notActive();
                                    }
                                    yield* requireActive(monitor.id);
                                    monitor.normalizeRuntimeConfig();

                                    const latest = yield* beats.latest;
                                    const previous = latest && {
                                        status: latest.status,
                                        retries: Number(latest.retries),
                                    };
                                    const model = models.newBeat();
                                    model.time = storedTime(yield* DateTime.now);
                                    model.monitor_id = monitor.id;
                                    model.ping = ping;
                                    model.msg = message;
                                    if (latest) {
                                        const passed = parseTime(model.time) - parseTime(latest.time);
                                        model.duration = Math.trunc(passed / 1000);
                                    }
                                    if (yield* attempt(() => models.isUnderMaintenance(monitor.id))) {
                                        model.msg = "Monitor under maintenance";
                                        model.status = MAINTENANCE;
                                    } else {
                                        const status = reported === "up" ? UP : DOWN;
                                        const counted = countRetries(
                                            monitor.isUpsideDown() ? flipStatus(status) : status,
                                            previous,
                                            monitor.maxretries
                                        );
                                        model.status = counted.status;
                                        model.retries = counted.retries;
                                    }

                                    yield* results.store(beats, {
                                        monitor,
                                        model,
                                        previous,
                                        tolerance: PUSH_RESEND_TOLERANCE_MS,
                                        details: models.details(monitor, model),
                                    });
                                    yield* results.publish(monitor, model);
                                })
                            );
                        },
                        Effect.annotateLogs(logModule("router"))
                    ),
                });
            })
        );
}
