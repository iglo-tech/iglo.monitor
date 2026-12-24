import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { lineage, MONITOR_TREE_SQL, MonitorTree } from "@/server/monitor-tree";
import { logModule } from "@/server/services/logging";
import { MonitorRunner } from "@/server/services/monitor-runner";
import type { LoadedMonitor, MonitorRunError } from "@/server/services/monitor-runner";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { getRandomInt } from "@/util/random";

export class MonitorNotOwned extends Schema.TaggedError<MonitorNotOwned>()("MonitorNotOwned", {
    message: Schema.String,
}) {}

type UserID = number | null;
type RunFailure = MonitorRunError | SqliteError;

const IdRow = Schema.Struct({ id: Schema.Int });
const AnyRow = Schema.Record(Schema.String, Schema.Unknown);

/** Milliseconds between the first checks of monitors that start together, so that they are not all sent at once. */
const startDelay = () => getRandomInt(300, 1000);

/**
 * Decides which monitors run. It alone knows the loaded monitors, and it makes the changes of one monitor wait for each
 * other in the order in which they arrive. Different monitors never wait for each other.
 */
export class MonitorLifecycle extends Context.Service<
    MonitorLifecycle,
    {
        /** Every monitor that was started and not removed, also a paused one. */
        readonly loaded: Effect.Effect<ReadonlyArray<LoadedMonitor>>;
        /** Marks a monitor as active and starts it in place of the one that runs. */
        start(userID: UserID, monitorID: number): Effect.Effect<void, MonitorNotOwned | RunFailure>;
        /** Marks a monitor as paused and waits until its check has ended. */
        pause(userID: UserID, monitorID: number): Effect.Effect<void, MonitorNotOwned | RunFailure>;
        /** Runs `work` in the turn of a monitor. `start` would wait forever in there, so it gets `restart` instead. */
        change<A, E>(
            userID: UserID,
            monitorID: number,
            work: (restart: Effect.Effect<void, RunFailure>) => Effect.Effect<A, E>
        ): Effect.Effect<A, E>;
        /** Stops a monitor and deletes it. */
        remove(userID: UserID, monitorID: number): Effect.Effect<void, RunFailure>;
        /** Removes everything below a group, and then the group. */
        removeTree(userID: UserID, monitorID: number): Effect.Effect<void, RunFailure>;
        /**
         * To call after a group above these monitors was paused, resumed, moved or removed. A monitor that has to run
         * again starts once its last check has ended. This does not wait for that.
         */
        refresh(monitorIDs: ReadonlyArray<number>): Effect.Effect<void, SqliteError>;
        /** Starts the active monitors one after the other. A client may change them meanwhile. */
        readonly startAll: Effect.Effect<void, MonitorRunError>;
        /** From now on no monitor and no check starts. */
        readonly beginShutdown: Effect.Effect<void>;
        /** Stops the monitors one after the other, by ID. */
        readonly stopAll: Effect.Effect<void, MonitorRunError>;
        /** Stops the monitors that run, and returns the effect that starts the same ones again. */
        readonly suspend: Effect.Effect<Effect.Effect<void, MonitorRunError>, MonitorRunError>;
        /** Stops and forgets every monitor, because the database is about to be replaced. */
        readonly unload: Effect.Effect<void, MonitorRunError>;
        /** Loads the active monitors of the new database and starts them at once. */
        readonly reload: Effect.Effect<void, MonitorRunError>;
    }
>()("iglo.monitor/services/MonitorLifecycle") {
    static readonly layer = Layer.effect(
        MonitorLifecycle,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const runner = yield* MonitorRunner;
            const scope = yield* Effect.scope;
            const monitors = new Map<number, LoadedMonitor>();
            /** The end of the last change of each monitor that has one waiting or running. */
            const lastChanges = new Map<number, Deferred.Deferred<void>>();
            let isShuttingDown = false;

            /**
             * The turn is taken when the effect starts. It cannot be interrupted: the next change would otherwise start
             * while the one before this still runs.
             */
            const inTurn = <A, E, R>(monitorID: number, change: Effect.Effect<A, E, R>) =>
                Effect.uninterruptible(
                    Effect.suspend(() => {
                        const previous = lastChanges.get(monitorID);
                        const end = Deferred.makeUnsafe<void>();
                        lastChanges.set(monitorID, end);
                        const finish = Effect.suspend(() => {
                            if (lastChanges.get(monitorID) === end) {
                                lastChanges.delete(monitorID);
                            }
                            return Deferred.succeed(end, undefined);
                        });
                        const work = previous ? Effect.andThen(Deferred.await(previous), change) : change;
                        return Effect.ensuring(work, finish);
                    })
                );

            const byID = () => [...monitors.values()].sort((a, b) => a.id - b.id);

            const startLoaded = (monitor: LoadedMonitor, firstDelay = 0) =>
                runner.start(monitor, { firstDelay, isShuttingDown: () => isShuttingDown });

            const run = Effect.fnUntraced(function* (monitorID: number, firstDelay: number) {
                const previous = monitors.get(monitorID);
                if (previous) {
                    yield* runner.stop(previous);
                }
                // Only now, because the alert of the last check may still have changed the database.
                const monitor = yield* runner.load(monitorID);
                if (isShuttingDown) {
                    return;
                }
                // Bug #455: a deleted monitor has no row, so this throws.
                monitors.set(monitor.id, monitor);
                yield* startLoaded(monitor, firstDelay);
            });

            const activate = Effect.fnUntraced(
                function* (userID: UserID, monitorID: number) {
                    yield* Effect.logInfo(`Resume Monitor: ${monitorID} User ID: ${userID}`);
                    yield* sqlite.exec("UPDATE monitor SET active = 1 WHERE id = ? AND user_id = ? ", [
                        monitorID,
                        userID,
                    ]);
                    yield* run(monitorID, 0);
                },
                Effect.annotateLogs(logModule("manage"))
            );

            const deactivate = Effect.fnUntraced(
                function* (userID: UserID, monitorID: number) {
                    yield* Effect.logInfo(`Pause Monitor: ${monitorID} User ID: ${userID}`);
                    yield* sqlite.exec("UPDATE monitor SET active = 0 WHERE id = ? AND user_id = ? ", [
                        monitorID,
                        userID,
                    ]);
                    const monitor = monitors.get(monitorID);
                    if (monitor) {
                        yield* runner.stop(monitor);
                        monitor.active = 0;
                    }
                },
                Effect.annotateLogs(logModule("manage"))
            );

            const requireOwner = (userID: UserID, monitorID: number) =>
                sqlite.getAll(IdRow, "SELECT id FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]).pipe(
                    Effect.filterOrFail(
                        (owned) => owned.length > 0,
                        () => new MonitorNotOwned({ message: "You do not own this monitor." })
                    )
                );

            const remove = Effect.fn("MonitorLifecycle.remove")(function* (userID: UserID, monitorID: number) {
                const monitor = monitors.get(monitorID);
                if (monitor?.user_id === userID) {
                    yield* runner.stop(monitor);
                    monitors.delete(monitorID);
                }
                yield* sqlite.exec("DELETE FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]);
            });

            const removeTree = (userID: UserID, monitorID: number): Effect.Effect<void, RunFailure> =>
                Effect.gen(function* () {
                    const children = yield* sqlite.getAll(
                        IdRow,
                        `SELECT id FROM monitor
                         WHERE parent = ? AND id NOT IN ${lineage("?")}
                         AND EXISTS (SELECT 1 FROM monitor AS above WHERE id = ? AND user_id = ? AND type = 'group')`,
                        [monitorID, monitorID, monitorID, userID]
                    );
                    yield* Effect.forEach(children, ({ id }) => removeTree(userID, id), { discard: true });
                    yield* inTurn(monitorID, remove(userID, monitorID));
                });

            const wake = (monitorID: number, firstDelay: number) =>
                inTurn(
                    monitorID,
                    Effect.suspend(() => (monitors.get(monitorID)?.isAsleep ? run(monitorID, firstDelay) : Effect.void))
                ).pipe(
                    Effect.tapCause((cause) => Effect.logError(`Monitor ${monitorID} did not start`, cause)),
                    Effect.annotateLogs(logModule("monitor"))
                );

            const refresh = Effect.fn("MonitorLifecycle.refresh")(function* (monitorIDs: ReadonlyArray<number>) {
                const tree = new MonitorTree(yield* sqlite.getAll(AnyRow, MONITOR_TREE_SQL));
                let firstDelay = 0;
                for (const monitorID of monitorIDs) {
                    const monitor = monitors.get(monitorID);
                    if (monitor?.isStop !== false) {
                        continue;
                    }
                    if (!tree.isRunnable(monitorID)) {
                        monitor.isAsleep = true;
                    } else if (monitor.isAsleep) {
                        // It takes its turn before this returns, so that a change that follows comes after it.
                        yield* Effect.forkIn(wake(monitorID, firstDelay), scope, { startImmediately: true });
                        firstDelay += startDelay();
                    }
                }
            });

            const loadActive = Effect.tap(runner.loadActive, (active) =>
                Effect.sync(() => {
                    for (const monitor of active) {
                        monitors.set(monitor.id, monitor);
                    }
                })
            );

            // Paused, edited or deleted since it was loaded, it has stopped, runs already or is gone.
            const startUnchanged = (monitorID: number) =>
                inTurn(
                    monitorID,
                    Effect.suspend(() => {
                        const monitor = monitors.get(monitorID);
                        return monitor && monitor.isStop === undefined ? run(monitorID, 0) : Effect.void;
                    })
                ).pipe(
                    Effect.catchCause((cause) => Effect.logError(`Monitor ${monitorID} did not start`, cause)),
                    Effect.annotateLogs(logModule("monitor"))
                );

            const stopEach = (stopped: ReadonlyArray<LoadedMonitor>) =>
                Effect.forEach(stopped, (monitor) => inTurn(monitor.id, runner.stop(monitor)), {
                    concurrency: "unbounded",
                    discard: true,
                });

            return MonitorLifecycle.of({
                loaded: Effect.sync(byID),
                start: Effect.fn("MonitorLifecycle.start")(function* (userID, monitorID) {
                    yield* requireOwner(userID, monitorID);
                    yield* inTurn(monitorID, activate(userID, monitorID));
                }),
                pause: Effect.fn("MonitorLifecycle.pause")(function* (userID, monitorID) {
                    yield* requireOwner(userID, monitorID);
                    yield* inTurn(monitorID, deactivate(userID, monitorID));
                }),
                change: (userID, monitorID, work) => inTurn(monitorID, work(activate(userID, monitorID))),
                remove: (userID, monitorID) => inTurn(monitorID, remove(userID, monitorID)),
                removeTree,
                refresh,
                startAll: Effect.flatMap(loadActive, (active) =>
                    Effect.forEach(
                        active,
                        ({ id }) =>
                            Effect.andThen(
                                startUnchanged(id),
                                Effect.suspend(() => Effect.sleep(startDelay()))
                            ),
                        { discard: true }
                    )
                ),
                beginShutdown: Effect.sync(() => {
                    isShuttingDown = true;
                }),
                // Not in their turns: a change that waits must not hold up the stop of a monitor.
                stopAll: Effect.suspend(() =>
                    Effect.forEach(byID(), (monitor) => runner.stop(monitor), { discard: true })
                ),
                suspend: Effect.suspend(() => {
                    const running = byID().filter(({ isStop }) => isStop === false);
                    return Effect.as(
                        stopEach(running),
                        Effect.forEach(running, (monitor) => inTurn(monitor.id, startLoaded(monitor)), {
                            concurrency: "unbounded",
                            discard: true,
                        })
                    );
                }),
                unload: Effect.andThen(
                    Effect.suspend(() => stopEach(byID())),
                    Effect.sync(() => monitors.clear())
                ),
                reload: Effect.flatMap(loadActive, (active) =>
                    Effect.forEach(active, (monitor) => inTurn(monitor.id, startLoaded(monitor)), { discard: true })
                ),
            });
        })
    );
}

/** The same service for Promise code that is not rewritten yet (#114, #116). A failure rejects with its error. */
export class MonitorLifecycleClient {
    readonly #runtime: Pick<ManagedRuntime<MonitorLifecycle, unknown>, "runPromise">;

    constructor(runtime: Pick<ManagedRuntime<MonitorLifecycle, unknown>, "runPromise">) {
        this.#runtime = runtime;
    }

    #run<A, E>(use: (lifecycle: MonitorLifecycle["Service"]) => Effect.Effect<A, E>): Promise<A> {
        return this.#runtime.runPromise(MonitorLifecycle.use(use));
    }

    loaded() {
        return this.#run(({ loaded }) => loaded);
    }

    start(userID: UserID, monitorID: number) {
        return this.#run((lifecycle) => lifecycle.start(userID, Number(monitorID)));
    }

    pause(userID: UserID, monitorID: number) {
        return this.#run((lifecycle) => lifecycle.pause(userID, Number(monitorID)));
    }

    /** `work` must use the `restart` that it gets, because `start` would wait for `work` itself. */
    change<A>(userID: UserID, monitorID: number, work: (restart: () => Promise<void>) => Promise<A>): Promise<A> {
        return this.#run((lifecycle) =>
            lifecycle.change(userID, monitorID, (restart) =>
                Effect.promise(() => work(() => this.#runtime.runPromise(restart)))
            )
        );
    }

    remove(userID: UserID, monitorID: number) {
        return this.#run((lifecycle) => lifecycle.remove(userID, Number(monitorID)));
    }

    removeTree(userID: UserID, monitorID: number) {
        return this.#run((lifecycle) => lifecycle.removeTree(userID, monitorID));
    }

    refresh(monitorIDs: ReadonlyArray<number>) {
        return this.#run((lifecycle) => lifecycle.refresh(monitorIDs));
    }

    startAll() {
        return this.#run(({ startAll }) => startAll);
    }

    beginShutdown() {
        return this.#run(({ beginShutdown }) => beginShutdown);
    }

    stopAll() {
        return this.#run(({ stopAll }) => stopAll);
    }

    /** Resolves to the function that starts the same monitors again. */
    suspend() {
        return this.#run(({ suspend }) => Effect.map(suspend, (resume) => () => this.#runtime.runPromise(resume)));
    }

    unload() {
        return this.#run(({ unload }) => unload);
    }

    reload() {
        return this.#run(({ reload }) => reload);
    }
}
