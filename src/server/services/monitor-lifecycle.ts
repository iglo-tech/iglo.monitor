import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
const TypeRow = Schema.Struct({ type: Schema.NullOr(Schema.String) });
const AnyRow = Schema.Record(Schema.String, Schema.Unknown);

/** Milliseconds between the first checks of monitors that start together, so that they are not all sent at once. */
const startDelay = () => getRandomInt(300, 1000);

/** The pause before an active monitor that could not be started is tried again. */
const RETRY_SECONDS = 5;

/**
 * Decides which monitors run. It alone knows the loaded monitors, and it makes the changes of one monitor wait for each
 * other in the order in which they arrive. Different monitors never wait for each other.
 *
 * A monitor that is active in the database always runs. If a start fails, whoever asked for it gets the error, and the
 * monitor is tried again until it runs or is no longer active.
 */
export class MonitorLifecycle extends Context.Service<
    MonitorLifecycle,
    {
        /** Every monitor that was started and not removed, also a paused one. */
        readonly loaded: Effect.Effect<ReadonlyArray<LoadedMonitor>>;
        /**
         * Marks a monitor as active and starts it in place of the one that runs. `announce` runs in the same turn, so
         * that clients hear of this change before the next one, which may delete the monitor.
         */
        start(
            userID: UserID,
            monitorID: number,
            announce?: Effect.Effect<void>
        ): Effect.Effect<void, MonitorNotOwned | RunFailure>;
        /** Marks a monitor as paused and waits until its check has ended. `announce` is the same as for a start. */
        pause(
            userID: UserID,
            monitorID: number,
            announce?: Effect.Effect<void>
        ): Effect.Effect<void, MonitorNotOwned | RunFailure>;
        /**
         * Runs `work` in the turn of a monitor. It must not wait for another turn: `start` and `remove` of the same
         * monitor would never come, and two changes could wait for each other. It gets `inTurn` instead.
         */
        change<A, E>(
            userID: UserID,
            monitorID: number,
            work: (inTurn: Record<"restart" | "remove", Effect.Effect<void, RunFailure>>) => Effect.Effect<A, E>
        ): Effect.Effect<A, E>;
        /** Stops a monitor and deletes it. */
        remove(userID: UserID, monitorID: number): Effect.Effect<void, RunFailure>;
        /**
         * Removes a monitor of a group, for a group with everything below it first. Each one is removed only if it is
         * still in its group when its turn comes. Returns every removed one, in that order.
         */
        removeFromGroup(
            userID: UserID,
            groupID: number,
            monitorID: number
        ): Effect.Effect<ReadonlyArray<number>, RunFailure>;
        /**
         * To call after a group above these monitors was paused, resumed, moved or removed. A monitor that has to run
         * again starts once its last check has ended. This does not wait for that.
         */
        refresh(monitorIDs: ReadonlyArray<number>): Effect.Effect<void, SqliteError>;
        /** Starts the active monitors one after the other. A client may change them meanwhile. */
        readonly startAll: Effect.Effect<void>;
        /** From now on no monitor and no check starts. */
        readonly beginShutdown: Effect.Effect<void>;
        /** Stops the monitors one after the other, by ID, also after one of them could not be stopped. */
        readonly stopAll: Effect.Effect<void>;
        /** Stops the monitors that run, or only the selected ones. Returns the effect that starts the same ones again. */
        suspend(isSelected?: (monitor: LoadedMonitor) => boolean): Effect.Effect<Effect.Effect<void>>;
        /** Stops and forgets every monitor, because the database is about to be replaced. */
        readonly unload: Effect.Effect<void>;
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
            /** The monitors that are tried again after a pause. */
            const retries = new Set<number>();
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
                monitors.set(monitor.id, monitor);
                yield* startLoaded(monitor, firstDelay);
                retries.delete(monitorID);
            });

            const startIfActive = Effect.fnUntraced(function* (monitorID: number) {
                const active = yield* sqlite.getAll(IdRow, "SELECT id FROM monitor WHERE id = ? AND active = 1", [
                    monitorID,
                ]);
                if (active.length > 0) {
                    yield* run(monitorID, 0);
                }
            });

            const startLater = (monitorID: number, cause: Cause.Cause<unknown>): Effect.Effect<void> =>
                Effect.suspend(() => {
                    if (retries.has(monitorID) || isShuttingDown) {
                        return Effect.void;
                    }
                    retries.add(monitorID);
                    // A start that succeeds meanwhile takes the monitor out of the set.
                    const retry = inTurn(
                        monitorID,
                        Effect.suspend(() =>
                            retries.delete(monitorID) && !isShuttingDown ? startIfActive(monitorID) : Effect.void
                        )
                    ).pipe(Effect.catchCause((failure) => startLater(monitorID, failure)));
                    return Effect.andThen(
                        Effect.logError(
                            `Monitor ${monitorID} did not start. If it is active, the next try is in ${RETRY_SECONDS} seconds.`,
                            cause
                        ),
                        Effect.forkIn(Effect.andThen(Effect.sleep(RETRY_SECONDS * 1000), retry), scope)
                    );
                }).pipe(Effect.annotateLogs(logModule("monitor")));

            /** For work after which an active monitor has to run. The failure stays the result. */
            const orStartLater = <A, E>(monitorID: number, work: Effect.Effect<A, E>) =>
                Effect.tapCause(work, (cause) => startLater(monitorID, cause));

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

            /** Asks again when the turn comes, because the change before may have deleted the monitor. */
            const inOwnTurn = <E>(userID: UserID, monitorID: number, change: Effect.Effect<void, E>) => {
                const ownership = requireOwner(userID, monitorID);
                return Effect.andThen(ownership, inTurn(monitorID, Effect.andThen(ownership, change)));
            };

            const remove = Effect.fn("MonitorLifecycle.remove")(
                function* (userID: UserID, monitorID: number) {
                    const monitor = monitors.get(monitorID);
                    if (monitor?.user_id === userID) {
                        yield* runner.stop(monitor);
                        monitors.delete(monitorID);
                    }
                    yield* sqlite.exec("DELETE FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]);
                },
                (removing, _userID, monitorID) => orStartLater(monitorID, removing)
            );

            /** The children of a group, without those that are in a parent loop with it. */
            const childrenOf = (groupID: number) =>
                Effect.map(
                    sqlite.getAll(IdRow, `SELECT id FROM monitor WHERE parent = ? AND id NOT IN ${lineage("?")}`, [
                        groupID,
                        groupID,
                    ]),
                    (children) => children.map(({ id }) => id)
                );

            /** Removes a monitor that is still in this group. A group with children stays, and returns them. */
            const removeUnlessParent = Effect.fnUntraced(function* (
                userID: UserID,
                groupID: number,
                monitorID: number,
                areChildrenGone: boolean
            ) {
                const [monitor] = yield* sqlite.getAll(
                    TypeRow,
                    "SELECT type FROM monitor WHERE id = ? AND parent = ? AND user_id = ? ",
                    [monitorID, groupID, userID]
                );
                const children = monitor?.type === "group" && !areChildrenGone ? yield* childrenOf(monitorID) : [];
                const isRemoved = monitor !== undefined && children.length === 0;
                if (isRemoved) {
                    yield* remove(userID, monitorID);
                }
                return { children, isRemoved };
            });

            // No turn is held while another one is awaited, so two deletes cannot block each other.
            const removeFromGroup = (
                userID: UserID,
                groupID: number,
                monitorID: number
            ): Effect.Effect<ReadonlyArray<number>, RunFailure> =>
                Effect.gen(function* () {
                    const first = yield* inTurn(monitorID, removeUnlessParent(userID, groupID, monitorID, false));
                    if (first.children.length === 0) {
                        return first.isRemoved ? [monitorID] : [];
                    }
                    const removed = yield* Effect.forEach(first.children, (id) =>
                        removeFromGroup(userID, monitorID, id)
                    );
                    const last = yield* inTurn(monitorID, removeUnlessParent(userID, groupID, monitorID, true));
                    return [...removed.flat(), ...(last.isRemoved ? [monitorID] : [])];
                });

            const wake = (monitorID: number, firstDelay: number) =>
                inTurn(
                    monitorID,
                    Effect.suspend(() =>
                        monitors.get(monitorID)?.isAsleep
                            ? orStartLater(monitorID, run(monitorID, firstDelay))
                            : Effect.void
                    )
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
                ).pipe(Effect.catchCause((cause) => startLater(monitorID, cause)));

            /** A server that cannot read its monitors yet tries again, because it would otherwise check nothing. */
            const loadActiveAtStart: Effect.Effect<ReadonlyArray<LoadedMonitor>> = Effect.suspend(() =>
                isShuttingDown ? Effect.succeed<ReadonlyArray<LoadedMonitor>>([]) : loadActive
            ).pipe(
                Effect.catchTag("MonitorRunError", ({ cause }) =>
                    Effect.logError(
                        `The monitors could not be loaded. The next try is in ${RETRY_SECONDS} seconds.`,
                        cause
                    ).pipe(
                        Effect.annotateLogs(logModule("monitor")),
                        Effect.andThen(Effect.sleep(RETRY_SECONDS * 1000)),
                        Effect.andThen(Effect.suspend(() => loadActiveAtStart))
                    )
                )
            );

            /**
             * Runs `work` in the turn of each selected monitor that is loaded by then. A change that waits may load another
             * one. It does not wait for the turns of the others.
             */
            const forEachLoaded = (
                work: (monitor: LoadedMonitor) => Effect.Effect<void>,
                isSelected: (monitor: LoadedMonitor) => boolean = () => true
            ) =>
                Effect.suspend(() => {
                    const mayMatch = (monitorID: number) => {
                        const monitor = monitors.get(monitorID);
                        return monitor === undefined || isSelected(monitor);
                    };
                    return Effect.forEach(
                        [...new Set([...monitors.keys(), ...lastChanges.keys()])].filter(mayMatch),
                        (monitorID) =>
                            inTurn(
                                monitorID,
                                Effect.suspend(() => {
                                    const monitor = monitors.get(monitorID);
                                    return monitor && isSelected(monitor) ? work(monitor) : Effect.void;
                                })
                            ),
                        { concurrency: "unbounded", discard: true }
                    );
                });

            /** Starts these monitors in their turns, unless a change has replaced or removed them. */
            const startAgain = (loaded: Iterable<LoadedMonitor>, concurrency: "unbounded" | 1) =>
                Effect.forEach(
                    loaded,
                    (monitor) =>
                        inTurn(
                            monitor.id,
                            Effect.suspend(() =>
                                monitors.get(monitor.id) === monitor
                                    ? orStartLater(monitor.id, startLoaded(monitor))
                                    : Effect.void
                            )
                        ),
                    { concurrency, discard: true }
                );

            return MonitorLifecycle.of({
                loaded: Effect.sync(byID),
                start: Effect.fn("MonitorLifecycle.start")((userID, monitorID, announce = Effect.void) =>
                    inOwnTurn(
                        userID,
                        monitorID,
                        Effect.andThen(orStartLater(monitorID, activate(userID, monitorID)), announce)
                    ).pipe(
                        // The monitor may be a new one that nobody else starts.
                        Effect.tapErrorTag("SqliteError", (error) => startLater(monitorID, Cause.fail(error)))
                    )
                ),
                pause: Effect.fn("MonitorLifecycle.pause")((userID, monitorID, announce = Effect.void) =>
                    inOwnTurn(userID, monitorID, Effect.andThen(deactivate(userID, monitorID), announce))
                ),
                change: (userID, monitorID, work) =>
                    inTurn(
                        monitorID,
                        work({
                            restart: orStartLater(monitorID, activate(userID, monitorID)),
                            remove: remove(userID, monitorID),
                        })
                    ),
                remove: (userID, monitorID) => inTurn(monitorID, remove(userID, monitorID)),
                removeFromGroup,
                refresh,
                startAll: Effect.flatMap(loadActiveAtStart, (active) =>
                    Effect.forEach(
                        active,
                        ({ id }) =>
                            Effect.suspend(() =>
                                isShuttingDown
                                    ? Effect.void
                                    : Effect.andThen(startUnchanged(id), Effect.sleep(startDelay()))
                            ),
                        { discard: true }
                    )
                ),
                beginShutdown: Effect.sync(() => {
                    isShuttingDown = true;
                }),
                // Not in their turns: a change that waits must not hold up the stop of a monitor.
                stopAll: Effect.suspend(() =>
                    Effect.forEach(byID(), (monitor) => Effect.exit(runner.stop(monitor)))
                ).pipe(Effect.flatMap(Exit.asVoidAll)),
                suspend: (isSelected) =>
                    Effect.suspend(() => {
                        const stopped = new Set<LoadedMonitor>();
                        const stopRunning = forEachLoaded((monitor) => {
                            if (monitor.isStop !== false) {
                                return Effect.void;
                            }
                            stopped.add(monitor);
                            return runner.stop(monitor);
                        }, isSelected);
                        const resume = Effect.suspend(() => startAgain(stopped, "unbounded"));
                        // Without a result nobody else could start them again.
                        return Effect.as(
                            Effect.onError(stopRunning, () => Effect.ignore(resume)),
                            resume
                        );
                    }),
                // Forgotten in the same turn, so that nothing wakes it up afterwards.
                unload: Effect.andThen(
                    forEachLoaded((monitor) =>
                        Effect.andThen(
                            runner.stop(monitor),
                            Effect.sync(() => monitors.delete(monitor.id))
                        )
                    ),
                    Effect.sync(() => retries.clear())
                ),
                reload: Effect.flatMap(loadActive, (active) => startAgain(active, 1)),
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

    start(userID: UserID, monitorID: number, announce?: () => Promise<void>) {
        return this.#run((lifecycle) => lifecycle.start(userID, monitorID, announce && Effect.promise(announce)));
    }

    pause(userID: UserID, monitorID: number, announce?: () => Promise<void>) {
        return this.#run((lifecycle) => lifecycle.pause(userID, monitorID, announce && Effect.promise(announce)));
    }

    /** `work` must use what it gets instead of `start` and `remove`, which would wait for `work` itself. */
    change<A>(
        userID: UserID,
        monitorID: number,
        work: (inTurn: Record<"restart" | "remove", () => Promise<void>>) => Promise<A>
    ): Promise<A> {
        return this.#run((lifecycle) =>
            lifecycle.change(userID, monitorID, ({ restart, remove }) =>
                Effect.promise(() =>
                    work({
                        restart: () => this.#runtime.runPromise(restart),
                        remove: () => this.#runtime.runPromise(remove),
                    })
                )
            )
        );
    }

    remove(userID: UserID, monitorID: number) {
        return this.#run((lifecycle) => lifecycle.remove(userID, monitorID));
    }

    removeFromGroup(userID: UserID, groupID: number, monitorID: number) {
        return this.#run((lifecycle) => lifecycle.removeFromGroup(userID, groupID, monitorID));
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
    suspend(isSelected?: (monitor: LoadedMonitor) => boolean) {
        return this.#run((lifecycle) =>
            Effect.map(lifecycle.suspend(isSelected), (resume) => () => this.#runtime.runPromise(resume))
        );
    }

    unload() {
        return this.#run(({ unload }) => unload);
    }

    reload() {
        return this.#run(({ reload }) => reload);
    }
}
