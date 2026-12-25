import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { MaintenanceRefused, readMaintenanceInput } from "@/server/maintenance/input";
import { Maintenance } from "@/server/maintenance/maintenance";
import type { MaintenanceHost } from "@/server/maintenance/maintenance";
import { isList } from "@/server/maintenance/pattern";
import { readableError } from "@/server/readable-error";
import { MaintenanceNotFound, MaintenanceRepository, newerStart } from "@/server/repositories/maintenances";
import type { MaintenanceValues } from "@/server/repositories/maintenances";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import type { SqliteError } from "@/server/services/sqlite";
import { makeTurns } from "@/server/services/turns";

/** The server could not tell its timezone, or could not send the list. */
class MaintenanceServerError extends Schema.TaggedError<MaintenanceServerError>()("MaintenanceServerError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const serverError = (cause: unknown) => new MaintenanceServerError({ message: errorMessage(cause), cause });

const logFailure = (text: string) => (error: Error) =>
    Effect.logError(`${text}: ${readableError(error).message}`).pipe(Effect.annotateLogs(logModule("maintenance")));

/** The parts that code which is not rewritten yet provides. */
export interface MaintenanceServer {
    getTimezone(): Promise<string>;
    sendMaintenanceListByUserID(userID: number): Promise<object>;
}

type Shown = ReturnType<Maintenance["toJSON"]>;
type Failure = MaintenanceRefused | MaintenanceNotFound | MaintenanceServerError | SqliteError;

/**
 * The maintenances of all accounts, and the jobs that open and close their windows. It alone starts and stops them. The
 * changes of one maintenance wait for each other in the order in which they arrive.
 */
export class Maintenances extends Context.Service<
    Maintenances,
    {
        /** Reads the maintenances from the database and starts the active ones. */
        readonly load: Effect.Effect<void, Failure>;
        /** Stops and forgets every maintenance, because the database is about to be replaced. */
        readonly unload: Effect.Effect<void>;
        /** What the pages of an account show, by ID. */
        list(userID: number | null): Effect.Effect<Record<string, Shown>, MaintenanceServerError>;
        show(userID: number, id: number): Effect.Effect<Shown, MaintenanceNotFound | MaintenanceServerError>;
        find(userID: number, id: number): Effect.Effect<Maintenance, MaintenanceNotFound>;
        /** Whether a window of this maintenance is open now. */
        isOpen(id: number): Effect.Effect<boolean, MaintenanceServerError>;
        /** Whether a window is open for a monitor or for a group above it. */
        covers(monitorID: number): Effect.Effect<boolean, MaintenanceServerError | SqliteError>;
        /**
         * Starts and stores what a client sent, and returns the new ID. One that cannot start is refused before anything
         * is stored. `relations` names the monitors, and `null` stands for none.
         */
        add(userID: number, input: unknown, relations: unknown): Effect.Effect<number, Failure>;
        /** With `null` as `relations`, it keeps its monitors. */
        edit(userID: number, id: number, input: unknown, relations: unknown): Effect.Effect<void, Failure>;
        resume(userID: number, id: number): Effect.Effect<void, Failure>;
        pause(userID: number, id: number): Effect.Effect<void, Failure>;
        remove(userID: number, id: number): Effect.Effect<void, Failure>;
        replaceMonitors(userID: number, id: number, monitors: unknown): Effect.Effect<void, Failure>;
        /**
         * To call after every change of the server timezone. It starts the maintenances again that use it, and sends
         * their owners the new list.
         * @returns The owners who got it
         */
        readonly followTimezone: Effect.Effect<ReadonlySet<number>>;
    }
>()("iglo.monitor/services/Maintenances") {
    static readonly layerFromServer = (serverOf: () => MaintenanceServer) =>
        Layer.effect(
            Maintenances,
            Effect.gen(function* () {
                const repository = yield* MaintenanceRepository;
                const runJob = yield* FiberSet.makeRuntimePromise();
                /** What the server runs, or has paused. Only the turn of a maintenance replaces or removes it here. */
                const running = new Map<number, Maintenance>();
                /** Changes when the database is replaced. */
                let databaseGeneration = 0;
                const { inTurn } = makeTurns();
                const notFound = new MaintenanceNotFound({ message: "Maintenance not found" });

                const serverTimezone = Effect.tryPromise({
                    try: async () => serverOf().getTimezone(),
                    catch: serverError,
                });

                /** Returns whether the list was sent. */
                const publish = (userID: number) =>
                    Effect.tryPromise({
                        try: async () => serverOf().sendMaintenanceListByUserID(userID),
                        catch: serverError,
                    }).pipe(
                        Effect.as(true),
                        Effect.catch((error) =>
                            Effect.as(logFailure("Could not publish maintenance list")(error), false)
                        )
                    );

                const host: MaintenanceHost = {
                    serverTimezone,
                    publish,
                    saveOpening: (id, start, previous) => {
                        const generation = databaseGeneration;
                        return repository.saveOpening(id, { start, previous }, () => generation === databaseGeneration);
                    },
                    // A window that opened is also stored if the server stops at that moment.
                    run: (work) => runJob(Effect.uninterruptible(work)),
                };

                const find = (userID: number, id: number) =>
                    Effect.suspend(() => {
                        const maintenance = running.get(id);
                        return maintenance?.user_id === userID ? Effect.succeed(maintenance) : Effect.fail(notFound);
                    });

                /** Another account must not wait for the turn. An earlier change may have replaced or deleted it. */
                const change = <A>(
                    userID: number,
                    id: number,
                    work: (maintenance: Maintenance) => Effect.Effect<A, Failure>
                ) => Effect.andThen(find(userID, id), inTurn(id, Effect.flatMap(find(userID, id), work)));

                const startIn = (maintenance: Maintenance, timezone: string) =>
                    Effect.try({
                        try: () => maintenance.start(host, timezone),
                        catch: (cause) => new MaintenanceRefused({ message: errorMessage(cause) }),
                    });

                /** An inactive maintenance does not run, so it needs no timezone. */
                const start = (maintenance: Maintenance) =>
                    maintenance.active
                        ? Effect.flatMap(maintenance.readTimezone(serverTimezone), (timezone) =>
                              startIn(maintenance, timezone)
                          )
                        : Effect.succeed(false);

                /**
                 * Starts a maintenance that is not stored yet, and stores it. `store` gets the start of a window that is
                 * already open. If one of both fails, nothing of it goes on.
                 */
                const startAndStore = <A>(
                    draft: Maintenance,
                    store: (opened: MaintenanceValues) => Effect.Effect<A, Failure>
                ) =>
                    Effect.gen(function* () {
                        const hasNewStart = yield* start(draft);
                        const { startError } = draft.modelMeta;
                        if (startError !== undefined) {
                            return yield* new MaintenanceRefused({ message: startError });
                        }
                        return yield* store(hasNewStart ? { last_start_date: draft.last_start_date } : {});
                    }).pipe(Effect.onError(() => Effect.sync(() => draft.stop())));

                /** Starts a stored maintenance again, and stores the start of a window that is already open. */
                const restart = Effect.fnUntraced(function* (id: number, maintenance: Maintenance, timezone: string) {
                    if (yield* startIn(maintenance, timezone)) {
                        const { last_start_date } = maintenance;
                        yield* repository.saveStart(id, { last_start_date });
                    }
                });

                /**
                 * Lets the jobs of a maintenance work, once it is stored and in the list. A failure to make up for a job
                 * that was due before is logged, because the change itself is stored.
                 */
                const release = (id: number, maintenance: Maintenance) =>
                    Effect.suspend(() => {
                        const { timezone } = maintenance.modelMeta;
                        return maintenance.release() && timezone !== undefined
                            ? Effect.catch(
                                  restart(id, maintenance, timezone),
                                  logFailure(`Could not start maintenance ${id} again`)
                              )
                            : Effect.void;
                    });

                /**
                 * Starts a maintenance again if its jobs were made for another timezone than it has now, like a start of
                 * the server does. A failure is logged, so that it stops nothing else.
                 * @returns The owner if it was started again, also if that failed
                 */
                const followTimezone = (id: number): Effect.Effect<number | null> => {
                    const logged = logFailure(`Could not reschedule maintenance ${id}`);
                    return inTurn(
                        id,
                        Effect.gen(function* () {
                            const maintenance = running.get(id);
                            if (!maintenance?.active) {
                                return null;
                            }
                            const timezone = yield* maintenance.readTimezone(serverTimezone);
                            if (timezone === maintenance.modelMeta.timezone) {
                                return null;
                            }
                            yield* Effect.catch(restart(id, maintenance, timezone), logged);
                            return maintenance.user_id;
                        })
                    ).pipe(Effect.catch((error) => Effect.map(logged(error), (): number | null => null)));
                };

                const readMonitorIDs = Effect.fnUntraced(function* (userID: number, items: unknown) {
                    if (!isList(items)) {
                        return yield* new MaintenanceRefused({ message: "Invalid relation list" });
                    }
                    const ids = new Set<number>();
                    for (const item of items) {
                        const id = typeof item === "object" && item !== null && "id" in item ? item.id : undefined;
                        if (typeof id !== "number" || !Number.isInteger(id)) {
                            return yield* new MaintenanceRefused({ message: "Invalid relation id" });
                        }
                        if (!(yield* repository.ownsMonitor(id, userID))) {
                            return yield* new MaintenanceRefused({ message: "Relation not found" });
                        }
                        ids.add(id);
                    }
                    return [...ids];
                });

                /** The monitors that a client chose, or null if it did not send any choice. */
                const readRelations = Effect.fnUntraced(function* (userID: number, relations: unknown) {
                    if (relations === null) {
                        return null;
                    }
                    if (!relations || typeof relations !== "object") {
                        return yield* new MaintenanceRefused({ message: "Invalid maintenance relations" });
                    }
                    return yield* readMonitorIDs(userID, "monitors" in relations ? relations.monitors : undefined);
                });

                /**
                 * Changes and starts a copy of the current row. The copy replaces the running maintenance only after it
                 * is stored, so a refused change leaves that one as it is.
                 */
                const replace = Effect.fnUntraced(function* (
                    current: Maintenance,
                    monitorIDs: ReadonlyArray<number> | null,
                    apply: (draft: Maintenance) => Effect.Effect<void, MaintenanceRefused>
                ) {
                    const { id } = current;
                    const row = yield* repository.find(id);
                    // Clients see fields that were never set differently from NULL, so those stay as the running
                    // maintenance has them.
                    const stored = Object.entries(row).filter(([, value]) => value !== null);
                    const draft = new Maintenance().import(current.export()).import(Object.fromEntries(stored));
                    draft.hold();
                    yield* apply(draft);
                    yield* startAndStore(draft, (opened) => {
                        const { last_start_date: _, ...values } = draft.export();
                        return repository.change(id, { ...values, ...opened }, monitorIDs);
                    });
                    draft.last_start_date = newerStart(draft.last_start_date, current.last_start_date);
                    current.stop();
                    running.set(id, draft);
                    yield* release(id, draft);
                });

                const isOpen = Effect.fnUntraced(function* (id: number) {
                    const maintenance = running.get(id);
                    const status =
                        maintenance?.getUndatedStatus() ??
                        maintenance?.getStatus(yield* maintenance.readTimezone(serverTimezone));
                    return status === "under-maintenance";
                });

                const stopAll = Effect.sync(() => {
                    for (const maintenance of running.values()) {
                        maintenance.stop();
                    }
                    running.clear();
                });
                yield* Effect.addFinalizer(() => stopAll);

                return Maintenances.of({
                    load: Effect.gen(function* () {
                        for (const row of yield* repository.list) {
                            const maintenance = new Maintenance().import(row);
                            running.set(row.id, maintenance);
                            if (yield* start(maintenance)) {
                                // The start also fills in what a row of an old version does not have.
                                const { cron, timezone, duration, last_start_date } = maintenance;
                                yield* repository.saveStart(row.id, { cron, timezone, duration, last_start_date });
                            }
                        }
                    }),
                    unload: Effect.andThen(
                        stopAll,
                        Effect.sync(() => {
                            databaseGeneration++;
                        })
                    ),
                    list: Effect.fn("Maintenances.list")(function* (userID: number | null) {
                        const own = [...running].filter(([, { user_id }]) => user_id === userID);
                        const readOnce = yield* Effect.cached(serverTimezone);
                        const shown = yield* Effect.forEach(own, ([id, maintenance]) =>
                            Effect.map(
                                maintenance.readTimezone(readOnce),
                                (timezone) => [id, maintenance.toJSON(timezone)] as const
                            )
                        );
                        return Object.fromEntries(shown);
                    }),
                    show: Effect.fn("Maintenances.show")(function* (userID: number, id: number) {
                        const maintenance = yield* find(userID, id);
                        return maintenance.toJSON(yield* maintenance.readTimezone(serverTimezone));
                    }),
                    find,
                    isOpen,
                    covers: Effect.fnUntraced(function* (monitorID: number) {
                        for (const id of yield* repository.covering(monitorID)) {
                            if (yield* isOpen(id)) {
                                return true;
                            }
                        }
                        return false;
                    }),
                    add: Effect.fn("Maintenances.add")(function* (userID: number, input: unknown, relations: unknown) {
                        const monitorIDs = yield* readRelations(userID, relations);
                        const maintenance = new Maintenance();
                        // Its jobs do nothing until it is in the list. From then on an error belongs to its schedule and
                        // no longer to this request.
                        maintenance.hold();
                        maintenance.importInput({ ...(yield* readMaintenanceInput(input)), user_id: userID });
                        // The row gets what the client sent, without what the start fills in.
                        const values = maintenance.export();
                        const id = yield* startAndStore(maintenance, (opened) =>
                            repository.add({ ...values, ...opened }, monitorIDs ?? [])
                        );
                        maintenance.id = id;
                        running.set(id, maintenance);
                        // From here on, other requests can change it. They have to wait for the release.
                        yield* inTurn(id, release(id, maintenance));
                        // The timezone of the server may have changed after the start read it.
                        yield* followTimezone(id);
                        return id;
                    }, Effect.uninterruptible),
                    edit: Effect.fn("Maintenances.edit")(
                        (userID: number, id: number, input: unknown, relations: unknown) =>
                            change(userID, id, (current) =>
                                Effect.flatMap(readRelations(userID, relations), (monitorIDs) =>
                                    replace(current, monitorIDs, (draft) =>
                                        Effect.map(readMaintenanceInput(input), (values) => {
                                            draft.importInput(values);
                                        })
                                    )
                                )
                            )
                    ),
                    resume: Effect.fn("Maintenances.resume")((userID: number, id: number) =>
                        change(userID, id, (current) =>
                            replace(current, null, (draft) =>
                                Effect.sync(() => {
                                    draft.active = true;
                                })
                            )
                        )
                    ),
                    pause: Effect.fn("Maintenances.pause")((userID: number, id: number) =>
                        change(userID, id, (maintenance) =>
                            Effect.map(repository.pause(id, userID), () => {
                                maintenance.active = false;
                                maintenance.stop();
                            })
                        )
                    ),
                    remove: Effect.fn("Maintenances.remove")((userID: number, id: number) =>
                        change(userID, id, (maintenance) =>
                            Effect.map(repository.delete(id, userID), () => {
                                maintenance.active = false;
                                maintenance.stop();
                                running.delete(id);
                            })
                        )
                    ),
                    replaceMonitors: Effect.fn("Maintenances.replaceMonitors")(function* (
                        userID: number,
                        id: number,
                        monitors: unknown
                    ) {
                        yield* find(userID, id);
                        yield* repository.replaceMonitors(id, yield* readMonitorIDs(userID, monitors));
                    }),
                    followTimezone: Effect.gen(function* () {
                        // Each one waits only for its own turn, so one that takes long does not hold up the others.
                        const owners = yield* Effect.forEach([...running.keys()], followTimezone, {
                            concurrency: "unbounded",
                        });
                        const informed = new Set<number>();
                        for (const owner of new Set(owners)) {
                            if (owner !== null && (yield* publish(owner))) {
                                informed.add(owner);
                            }
                        }
                        return informed;
                    }),
                });
            })
        );
}
