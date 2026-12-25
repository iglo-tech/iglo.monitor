import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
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
const IntervalRow = Schema.Struct({ interval: Schema.Finite });
const TypeRow = Schema.Struct({ type: Schema.NullOr(Schema.String) });
const AnyRow = Schema.Record(Schema.String, Schema.Unknown);

/** Milliseconds between the first checks of monitors that start together, so that they are not all sent at once. */
const startDelay = () => getRandomInt(300, 1000);

/** Seconds before the first tries after a failed start. */
const RETRY_PAUSES = [1, 2, 5, 10];
const LONGEST_RETRY_PAUSE = 30;
const LOG_PAUSE_MS = 60_000;

/** Failed starts in a row. */
interface Attempts {
    readonly count: number;
    readonly loggedAt: number;
}

/** A monitor that could not be started. Each try has an object of its own, so that an older timer cannot start it. */
interface Waiting extends Attempts {
    /** Seconds between its checks, if they are known. */
    readonly interval: number | undefined;
}

type State = LoadedMonitor | Waiting;

const isLoaded = (state: State | undefined): state is LoadedMonitor => state !== undefined && !("loggedAt" in state);

const pauseAfter = ({ count }: Attempts, interval = LONGEST_RETRY_PAUSE) =>
    Math.min(RETRY_PAUSES[count - 1] ?? LONGEST_RETRY_PAUSE, interval) * 1000;

/** Logs the first failure, and one a minute after it. */
const countFailure = Effect.fnUntraced(
    function* (previous: Attempts | undefined, message: string, cause: Cause.Cause<unknown>) {
        const now = yield* Clock.currentTimeMillis;
        const count = (previous?.count ?? 0) + 1;
        if (previous && now - previous.loggedAt < LOG_PAUSE_MS) {
            return { count, loggedAt: previous.loggedAt };
        }
        yield* Effect.logError(`${message} It is tried again.`, cause);
        return { count, loggedAt: now };
    },
    Effect.annotateLogs(logModule("monitor"))
);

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
        /** Every monitor that was started and not removed, also a paused one, but none that waits for another try. */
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
        /**
         * Stops the monitors that run, or only the selected ones. Returns the effect that starts the same ones again.
         * A monitor that waits for another try does not start meanwhile, whoever owns it.
         */
        suspend(isSelected?: (monitor: LoadedMonitor) => boolean): Effect.Effect<Effect.Effect<void>>;
        /** Stops and forgets every monitor, because the database is about to be replaced. */
        readonly unload: Effect.Effect<void>;
        /** Loads the active monitors of the new database and starts them at once. */
        readonly reload: Effect.Effect<void, SqliteError>;
    }
>()("iglo.monitor/services/MonitorLifecycle") {
    static readonly layer = Layer.effect(
        MonitorLifecycle,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const runner = yield* MonitorRunner;
            const scope = yield* Effect.scope;
            /**
             * What each monitor does. Only its own turn changes this. A monitor without an entry was not started, or is
             * deleted.
             */
            const states = new Map<number, State>();
            /** The end of the last change of each monitor that has one waiting or running. */
            const lastChanges = new Map<number, Deferred.Deferred<void>>();
            let isShuttingDown = false;
            /** Changes when the database is replaced, which ends a start of the server that still runs. */
            let generation = 0;

            const loadedMonitor = (monitorID: number) => {
                const state = states.get(monitorID);
                return isLoaded(state) ? state : undefined;
            };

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

            const byID = () => [...states.values()].filter(isLoaded).sort((a, b) => a.id - b.id);

            const startLoaded = (monitor: LoadedMonitor, firstDelay = 0) =>
                runner.start(monitor, { firstDelay, isShuttingDown: () => isShuttingDown });

            const run = Effect.fnUntraced(function* (monitorID: number, firstDelay: number) {
                const previous = states.get(monitorID);
                if (isLoaded(previous)) {
                    yield* runner.stop(previous);
                }
                // Only now, because the alert of the last check may still have changed the database.
                const monitor = yield* runner.load(monitorID);
                if (isShuttingDown) {
                    return;
                }
                states.set(monitorID, monitor);
                yield* startLoaded(monitor, firstDelay);
                if (previous && !isLoaded(previous)) {
                    yield* Effect.logInfo(`Monitor ${monitorID} runs after ${previous.count} failed starts`).pipe(
                        Effect.annotateLogs(logModule("monitor"))
                    );
                }
            });

            const startIfActive = Effect.fnUntraced(function* (monitorID: number) {
                const active = yield* sqlite.getAll(IdRow, "SELECT id FROM monitor WHERE id = ? AND active = 1", [
                    monitorID,
                ]);
                if (active.length > 0) {
                    yield* run(monitorID, 0);
                } else {
                    states.delete(monitorID);
                }
            });

            /** Unknown if the database cannot be read either. */
            const storedInterval = (monitorID: number): Effect.Effect<number | undefined> =>
                sqlite.getAll(IntervalRow, "SELECT interval FROM monitor WHERE id = ?", [monitorID]).pipe(
                    Effect.map((rows): number | undefined => rows.at(0)?.interval),
                    Effect.catchCause(() => Effect.succeed<number | undefined>(undefined))
                );

            /** Lets a monitor wait for another try. Only in its turn, like the work that failed. */
            const startLater = (
                monitorID: number,
                before: State | undefined,
                cause: Cause.Cause<unknown>
            ): Effect.Effect<void> =>
                Effect.gen(function* () {
                    if (isShuttingDown) {
                        return;
                    }
                    const running = loadedMonitor(monitorID);
                    if (running) {
                        yield* Effect.exit(runner.stop(running));
                    }
                    const attempts = yield* countFailure(
                        isLoaded(before) ? undefined : before,
                        `Monitor ${monitorID} did not start.`,
                        cause
                    );
                    const known = isLoaded(before) ? before.model.interval : before?.interval;
                    const interval = known ?? (yield* storedInterval(monitorID));
                    const waiting: Waiting = { ...attempts, interval };
                    states.set(monitorID, waiting);
                    const retry = inTurn(
                        monitorID,
                        Effect.suspend(() =>
                            states.get(monitorID) === waiting && !isShuttingDown
                                ? orStartLater(monitorID, startIfActive(monitorID))
                                : Effect.void
                        )
                    );
                    yield* Effect.forkIn(
                        Effect.andThen(Effect.sleep(pauseAfter(attempts, interval)), Effect.exit(retry)),
                        scope
                    );
                });

            /** For work after which an active monitor has to run. The failure stays the result. */
            const orStartLater = <A, E>(monitorID: number, work: Effect.Effect<A, E>) =>
                Effect.suspend(() => {
                    const before = states.get(monitorID);
                    return Effect.tapCause(work, (cause) => startLater(monitorID, before, cause));
                });

            /** Leaves a monitor alone that somebody has started, paused or deleted since its ID was read. */
            const startUnknown = (monitorID: number) =>
                inTurn(
                    monitorID,
                    Effect.suspend(() =>
                        states.has(monitorID) || isShuttingDown
                            ? Effect.void
                            : orStartLater(monitorID, startIfActive(monitorID))
                    )
                ).pipe(Effect.exit, Effect.asVoid);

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
                    const monitor = loadedMonitor(monitorID);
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
                    const monitor = loadedMonitor(monitorID);
                    if (monitor?.user_id === userID) {
                        yield* runner.stop(monitor);
                        states.delete(monitorID);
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
                        loadedMonitor(monitorID)?.isAsleep
                            ? orStartLater(monitorID, run(monitorID, firstDelay))
                            : Effect.void
                    )
                );

            const refresh = Effect.fn("MonitorLifecycle.refresh")(function* (monitorIDs: ReadonlyArray<number>) {
                const tree = new MonitorTree(yield* sqlite.getAll(AnyRow, MONITOR_TREE_SQL));
                let firstDelay = 0;
                for (const monitorID of monitorIDs) {
                    const monitor = loadedMonitor(monitorID);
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

            const activeIDs = Effect.map(
                sqlite.getAll(IdRow, "SELECT id FROM monitor WHERE active = 1 ORDER BY id"),
                (active) => active.map(({ id }) => id)
            );

            /** A server that cannot read its monitors yet tries again, because it would otherwise check nothing. */
            const activeIDsAtStart = (previous?: Attempts): Effect.Effect<ReadonlyArray<number>> =>
                Effect.catchTag(activeIDs, "SqliteError", (error) =>
                    Effect.gen(function* () {
                        const attempts = yield* countFailure(
                            previous,
                            "The list of monitors could not be read.",
                            Cause.fail(error.cause)
                        );
                        yield* Effect.sleep(pauseAfter(attempts));
                        return isShuttingDown ? [] : yield* activeIDsAtStart(attempts);
                    })
                );

            /**
             * Runs `work` in the turn of each selected monitor that has a state by then. A change that waits may start
             * another one. It does not wait for the turns of the others.
             */
            const forEachState = (
                work: (state: State, monitorID: number) => Effect.Effect<void>,
                isSelected: (monitor: LoadedMonitor) => boolean = () => true
            ) =>
                Effect.suspend(() => {
                    const mayMatch = (monitorID: number) => {
                        const state = states.get(monitorID);
                        return !isLoaded(state) || isSelected(state);
                    };
                    return Effect.forEach(
                        [...new Set([...states.keys(), ...lastChanges.keys()])].filter(mayMatch),
                        (monitorID) =>
                            inTurn(
                                monitorID,
                                Effect.suspend(() => {
                                    const state = states.get(monitorID);
                                    return state && mayMatch(monitorID) ? work(state, monitorID) : Effect.void;
                                })
                            ),
                        { concurrency: "unbounded", discard: true }
                    );
                });

            /** Starts these monitors in their turns, unless a change has replaced or removed them. */
            const startAgain = (loaded: Iterable<LoadedMonitor>) =>
                Effect.forEach(
                    loaded,
                    (monitor) =>
                        inTurn(
                            monitor.id,
                            Effect.suspend(() =>
                                states.get(monitor.id) === monitor
                                    ? orStartLater(monitor.id, startLoaded(monitor))
                                    : Effect.void
                            )
                        ),
                    { concurrency: "unbounded", discard: true }
                );

            return MonitorLifecycle.of({
                loaded: Effect.sync(byID),
                start: Effect.fn("MonitorLifecycle.start")((userID, monitorID, announce = Effect.void) =>
                    inOwnTurn(
                        userID,
                        monitorID,
                        Effect.andThen(orStartLater(monitorID, activate(userID, monitorID)), announce)
                    ).pipe(
                        // It may be a new monitor that nobody else starts.
                        Effect.tapErrorTag("SqliteError", (error) =>
                            inTurn(
                                monitorID,
                                Effect.suspend(() =>
                                    states.has(monitorID)
                                        ? Effect.void
                                        : startLater(monitorID, undefined, Cause.fail(error))
                                )
                            )
                        )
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
                startAll: Effect.gen(function* () {
                    const own = generation;
                    for (const monitorID of yield* activeIDsAtStart()) {
                        if (isShuttingDown || generation !== own) {
                            return;
                        }
                        yield* startUnknown(monitorID);
                        yield* Effect.sleep(startDelay());
                    }
                }),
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
                        const waiting = new Set<number>();
                        const stopRunning = forEachState((state, monitorID) => {
                            if (!isLoaded(state)) {
                                states.delete(monitorID);
                                waiting.add(monitorID);
                                return Effect.void;
                            }
                            if (state.isStop !== false) {
                                return Effect.void;
                            }
                            stopped.add(state);
                            return runner.stop(state);
                        }, isSelected);
                        const resume = Effect.suspend(() =>
                            Effect.andThen(
                                Effect.forEach(waiting, startUnknown, { concurrency: "unbounded", discard: true }),
                                startAgain(stopped)
                            )
                        );
                        // Without a result nobody else could start them again.
                        return Effect.as(
                            Effect.onError(stopRunning, () => Effect.ignore(resume)),
                            resume
                        );
                    }),
                // Forgotten in the same turn, so that nothing wakes it up or tries it again afterwards.
                unload: Effect.suspend(() => {
                    generation++;
                    return forEachState((state, monitorID) =>
                        Effect.andThen(
                            isLoaded(state) ? runner.stop(state) : Effect.void,
                            Effect.sync(() => states.delete(monitorID))
                        )
                    );
                }),
                reload: Effect.flatMap(activeIDs, (active) => Effect.forEach(active, startUnknown, { discard: true })),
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
