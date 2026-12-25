import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { MAX_INTERVAL_SECOND, MIN_INTERVAL_SECOND } from "@/constants";
import { writeAlways } from "@/server/logger";
import type { CheckedMonitor, CheckRun } from "@/server/monitor-check";
import { ErrorLog } from "@/server/services/error-log";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { countFailure, isDatabaseLocked } from "@/server/services/repeated-failures";
import type { Attempts } from "@/server/services/repeated-failures";

export class MonitorRunError extends Schema.TaggedError<MonitorRunError>()("MonitorRunError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** The parts of the `Monitor` model that the loop and the lifecycle need. A check reads the rest. */
export interface MonitorModel extends Pick<CheckedMonitor, "id" | "interval" | "type"> {
    readonly user_id: number | null;
    readonly active: number;
    proxy_id?: unknown;
    /** Puts the stored numbers in range. */
    normalizeRuntimeConfig(): void;
}

/** A monitor as it was stored when it was loaded, and how it runs. */
export class LoadedMonitor {
    readonly id: number;
    readonly user_id: number | null;
    active: number;
    /** Not set before the first start. */
    isStop?: boolean;
    /** A group above it is paused, so it waits without checking. */
    isAsleep = false;

    constructor(readonly model: MonitorModel) {
        this.id = model.id;
        this.user_id = model.user_id;
        this.active = model.active;
    }
}

export interface StartOptions {
    /** Milliseconds before the first check. A push monitor waits for its interval instead. */
    readonly firstDelay: number;
    /** Asked before each check. */
    readonly isShuttingDown: () => boolean;
}

interface Checks {
    /** Whether no group above it is paused. */
    areGroupsActive(monitorID: number): Effect.Effect<boolean, MonitorRunError>;
    /** Checks once. Returns the milliseconds until the next check, or null if the signal aborted meanwhile. */
    check(model: MonitorModel, run: CheckRun, signal: AbortSignal): Effect.Effect<number | null, MonitorRunError>;
}

interface LegacyMonitors<R> {
    load: (monitorID: number) => Promise<MonitorModel>;
    /** Runs once, so that a check does not look up its services. */
    readonly makeChecks: Effect.Effect<Checks, never, R>;
}

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) => new MonitorRunError({ message: errorMessage(cause), cause }),
    });

/** A clock that was set back makes a delay too long for a timer, which would then end at once. */
const inRange = (delay: number) =>
    delay >= 1 && delay <= MAX_INTERVAL_SECOND * 1000 ? delay : MIN_INTERVAL_SECOND * 1000;

/** Nobody looks at the fiber of a loop, so a mistake in it must not end it unnoticed. */
const survive = <A>(work: Effect.Effect<A>, fallback: A) =>
    Effect.catchDefect(work, (defect) =>
        Effect.logError("The check loop failed and goes on", defect).pipe(Effect.exit, Effect.as(fallback))
    );

/** Loads monitors and runs their checks, each monitor in a fiber of its own. */
export class MonitorRunner extends Context.Service<
    MonitorRunner,
    {
        load(monitorID: number): Effect.Effect<LoadedMonitor, MonitorRunError>;
        /** Does not wait for the first check. */
        start(monitor: LoadedMonitor, options: StartOptions): Effect.Effect<void>;
        /** Ends the wait for the next check, and a check that runs. Waits for a result that is being stored. */
        stop(monitor: LoadedMonitor): Effect.Effect<void>;
    }
>()("iglo.monitor/services/MonitorRunner") {
    /** What a check does stays in the `Monitor` model and its modules until they are rewritten (#112, #115). */
    static readonly layerFromModels = <R>({ load, makeChecks }: LegacyMonitors<R>) =>
        Layer.effect(
            MonitorRunner,
            Effect.gen(function* () {
                const errorLog = yield* ErrorLog;
                const scope = yield* Effect.scope;
                const checks = yield* makeChecks;
                /** By ID, so that a monitor never has two loops, also after it was loaded again. */
                const runs = new Map<
                    number,
                    { monitor: LoadedMonitor; controller: AbortController; fiber: Fiber.Fiber<void> }
                >();

                const report = Effect.fnUntraced(function* ({ cause }: MonitorRunError) {
                    yield* Effect.sync(() => writeAlways("monitor", "error", cause));
                    yield* errorLog.record(cause);
                    yield* Effect.logError("Please report to https://github.com/iglo-tech/iglo.monitor/issues");
                    yield* Effect.logInfo("Try to restart the monitor");
                });

                const loop = Effect.fnUntraced(
                    function* (monitor: LoadedMonitor, signal: AbortSignal, options: StartOptions) {
                        const { model } = monitor;
                        const interval = model.interval * 1000;
                        const run: CheckRun = {
                            previousBeat: undefined,
                            retries: 0,
                            isStopped: () => signal.aborted,
                            fallAsleep: () => {
                                monitor.isAsleep = true;
                            },
                            wakeUp: () => {
                                const wasAsleep = monitor.isAsleep;
                                monitor.isAsleep = false;
                                return wasAsleep;
                            },
                        };
                        /** The checks in a row that failed because another program uses the database. */
                        let locked: Attempts | undefined;
                        const reportFailure = Effect.fnUntraced(function* (error: MonitorRunError) {
                            if (signal.aborted) {
                                return;
                            }
                            if (isDatabaseLocked(error.cause)) {
                                const message = `The check of monitor ${monitor.id} failed.`;
                                locked = yield* countFailure(locked, message, Cause.fail(error.cause));
                            } else {
                                yield* report(error);
                            }
                        });
                        const reportRecovery = Effect.suspend(() => {
                            if (!locked || signal.aborted) {
                                return Effect.void;
                            }
                            const { count } = locked;
                            locked = undefined;
                            return Effect.logInfo(
                                `Monitor ${monitor.id} is checked again after ${count} failed checks`
                            );
                        });
                        /** After an error the monitor goes on in its interval. */
                        const orReport = <A>(work: Effect.Effect<A, MonitorRunError>, fallback: A) => {
                            const reported = Effect.catchTag(work, "MonitorRunError", (error) =>
                                Effect.as(reportFailure(error), fallback)
                            );
                            return survive(reported, fallback);
                        };

                        let delay: number | null = options.firstDelay;
                        if (model.type === "push") {
                            delay = interval;
                            // Marked before its first check, so that a group that resumes earlier gives it a full
                            // interval too.
                            const isActive = yield* orReport(checks.areGroupsActive(monitor.id), true);
                            if (!isActive && !signal.aborted) {
                                monitor.isAsleep = true;
                            }
                        }
                        while (delay !== null && !signal.aborted) {
                            if (delay !== 0) {
                                yield* Effect.interruptible(Effect.sleep(inRange(delay)));
                            }
                            // The shutdown stops the monitors one after the other, so a later one can still wake up.
                            if (yield* survive(Effect.sync(options.isShuttingDown), false)) {
                                return;
                            }
                            const check = checks.check(model, run, signal);
                            delay = yield* orReport<number | null>(
                                Effect.tap(check, () => reportRecovery),
                                interval
                            );
                        }
                    },
                    Effect.annotateLogs(logModule("monitor"))
                );

                const stop = (monitor: LoadedMonitor) =>
                    Effect.suspend(() => {
                        monitor.isStop = true;
                        monitor.isAsleep = false;
                        const run = runs.get(monitor.id);
                        if (!run) {
                            return Effect.void;
                        }
                        run.monitor.isStop = true;
                        run.monitor.isAsleep = false;
                        run.controller.abort(new Error("Monitor stopped"));
                        return Effect.andThen(
                            Fiber.interrupt(run.fiber),
                            Effect.sync(() => {
                                if (runs.get(monitor.id) === run) {
                                    runs.delete(monitor.id);
                                }
                            })
                        );
                    });

                return MonitorRunner.of({
                    load: (monitorID) =>
                        Effect.map(
                            attempt(() => load(monitorID)),
                            (model) => new LoadedMonitor(model)
                        ),
                    start: Effect.fnUntraced(function* (monitor, options) {
                        yield* stop(monitor);
                        monitor.model.normalizeRuntimeConfig();
                        monitor.isStop = false;
                        const controller = new AbortController();
                        // Only its waits can be interrupted. A check ends itself on the signal.
                        const fiber = yield* Effect.forkIn(loop(monitor, controller.signal, options), scope, {
                            startImmediately: true,
                            uninterruptible: true,
                        });
                        runs.set(monitor.id, { monitor, controller, fiber });
                    }),
                    stop,
                });
            })
        );
}
