import { dataPathsIn } from "@/server/services/data-directory";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database as BunDatabase } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { makeDatabaseSnapshot, SnapshotError } from "@/server/database-snapshot";
import { answerWith } from "../request-handler";
import { makeSnapshotRoutes } from "@/server/snapshot-routes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { KumaDatabase } from "@/server/services/kuma-database";
import { makeDatabaseConnection } from "@/server/services/database-connection";
import { MonitorLifecycle, MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import { fakeRunnerLayer } from "@/../test/monitor-checks";
import { monitorOf } from "@/../test/monitors";
import type { AppRuntime } from "@/server/app-runtime";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { LoadedMonitor } from "@/server/services/monitor-runner";
import { Sqlite } from "@/server/services/sqlite";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { makeMaintenanceGate as makeGate } from "../maintenance-gate";
import { scheduleBackgroundJobs, stopBackgroundJobs } from "@/server/jobs";
import { incrementalVacuum } from "@/server/jobs/incremental-vacuum";
import { databaseSocketHandler } from "@/server/socket-handlers/database-socket-handler";

type Store = Parameters<typeof makeDatabaseConnection>[0]["store"];
type CronClass = NonNullable<Parameters<typeof scheduleBackgroundJobs>[3]>;
type JobCallback = ConstructorParameters<CronClass>[2];
type Gate = ReturnType<typeof makeMaintenanceGate>;
type Connection = ReturnType<typeof connectionTo>;
type Copy = Parameters<typeof makeDatabaseSnapshot>[0]["copy"];
type DataPaths = Pick<ReturnType<typeof dataPathsIn>, "sqlitePath">;
type AppServices = ManagedRuntime.ManagedRuntime.Services<AppRuntime>;

/** What stops before a snapshot and starts after it. */
interface Users {
    stop(): Promise<number | void>;
    reload(): Promise<number | void>;
}

const unused = () => {
    throw new Error("This test does not use it");
};

/** A store that has only these methods. */
const storeOf = (methods: Partial<Store>): Store => ({
    connect: unused,
    close: unused,
    isOpen: unused,
    exec: unused,
    getAll: unused,
    getCell: unused,
    transact: unused,
    ...methods,
});

const sqliteRuntime = (store: Store) =>
    ManagedRuntime.make(Layer.merge(Sqlite.layerFromStore(store), Layer.mock(DataRetention, {})));

const temporaryDirectories: Array<string> = [];
let scheduledJobs: ReturnType<typeof scheduleBackgroundJobs>;

const deferred = () => Promise.withResolvers<void>();

/** Keeps the callbacks of the jobs instead of running them. */
function makeFakeCron() {
    const callbacks = new Map<string, JobCallback>();
    class FakeCron {
        constructor(_interval: string, options: { name: string }, callback: JobCallback) {
            callbacks.set(options.name, callback);
        }
        stop() {}
    }
    const run = async (name: string) => {
        const callback = callbacks.get(name);
        if (!callback) {
            throw new Error(`There is no job ${name}`);
        }
        await callback();
    };
    return { FakeCron, run };
}

function requireError(error: unknown) {
    if (!(error instanceof Error)) {
        throw new TypeError(`This is not an error: ${String(error)}`);
    }
    return error;
}

/** The error of work that has to fail. */
async function errorOf(work: Promise<void>) {
    const outcome: unknown = await work.then(
        () => null,
        (error: unknown) => error
    );
    return requireError(outcome);
}

function messagesOf({ cause }: Error) {
    if (!(cause instanceof AggregateError)) {
        throw new TypeError(`This is not a list of errors: ${String(cause)}`);
    }
    return cause.errors.map((error) => requireError(error).message);
}

interface FakeStoreOptions {
    failConnectCalls?: Array<number>;
    failExec?: (sql: string) => Error | null;
}

function createFakeStore({ failConnectCalls = [], failExec }: FakeStoreOptions = {}) {
    let open = true;
    let connectCount = 0;
    const calls: Array<[name: string, detail?: string | number]> = [];
    const store = storeOf({
        exec: async (sql) => {
            calls.push(["exec", sql]);
            const error = failExec?.(sql);
            if (error) {
                throw error;
            }
        },
        getAll: async () => [],
        getCell: async () => "3.49.0",
        close: async () => {
            calls.push(["close"]);
            open = false;
        },
        connect: async () => {
            connectCount++;
            calls.push(["connect", connectCount]);
            if (failConnectCalls.includes(connectCount)) {
                throw new Error(`connect failed ${connectCount}`);
            }
            open = true;
        },
        isOpen: () => open,
    });
    return { ...store, calls };
}

function createSnapshotDatabase(filePath: string, marker: string) {
    const db = new BunDatabase(filePath, { create: true, strict: true });
    db.run("CREATE TABLE monitor (id INTEGER PRIMARY KEY)");
    db.run('CREATE TABLE setting (id INTEGER PRIMARY KEY, "key" TEXT, value TEXT)');
    db.run("CREATE TABLE user (id INTEGER PRIMARY KEY)");
    db.run('INSERT INTO setting ("key", value) VALUES (?, ?)', ["marker", marker]);
    db.close();
}

function readMarker(filePath: string) {
    const db = new BunDatabase(filePath, { readonly: true, strict: true });
    try {
        const row = db.query<{ value: string }, [string]>('SELECT value FROM setting WHERE "key" = ?').get("marker");
        if (!row) {
            throw new Error("The database has no marker");
        }
        return row.value;
    } finally {
        db.close();
    }
}

/** The gate for Promise code, with the runtime that owns it. */
function makeMaintenanceGate() {
    const runtime = ManagedRuntime.make(DatabaseMaintenance.layer);
    return Object.assign(makeGate(runtime), { runtime });
}

/** The same gate for a request, which waits for the maintenance of `coordinator`. */
const gateOf = ({ runtime }: Pick<Gate, "runtime">) =>
    Layer.effect(
        DatabaseMaintenance,
        Effect.map(runtime.contextEffect, (context) => Context.get(context, DatabaseMaintenance))
    );

const fromPromise = (work: Users["stop"]) => Effect.promise(async () => void (await work()));
const usersOf = ({ stop, reload }: Users) => ({ stop: fromPromise(stop), start: fromPromise(reload) });

function takeSqliteSnapshot(
    { snapshotConnection }: Connection,
    { sqlitePath }: DataPaths,
    gate: Gate,
    users: Users,
    copy: Copy
) {
    const snapshot = makeDatabaseSnapshot({ sqlitePath, connection: snapshotConnection, copy });
    return gate.runtime.runPromise(snapshot.take(usersOf(users)));
}

function restoreSqliteSnapshot(
    { snapshotConnection }: Connection,
    { sqlitePath }: DataPaths,
    gate: Gate,
    users: Users
) {
    const snapshot = makeDatabaseSnapshot({ sqlitePath, connection: snapshotConnection });
    return gate.runtime.runPromise(snapshot.restore(usersOf(users)));
}

/** The snapshot routes as the server has them in development. */
function snapshotRoutes(
    { services }: Awaited<ReturnType<typeof runtimeWithMonitors>>,
    gate: Gate,
    store: Store,
    { sqlitePath }: DataPaths
) {
    // To ask for any other service of the server is a defect.
    const context = Effect.map(Effect.all([services, gate.runtime.contextEffect]), (contexts) =>
        Context.makeUnsafe<AppServices>(new Map(contexts.flatMap(({ mapUnsafe }) => [...mapUnsafe])))
    );
    return makeSnapshotRoutes({
        runtime: {
            runPromise: (effect, options) =>
                Effect.runPromise(
                    Effect.flatMap(context, (all) => Effect.provide(effect, all)),
                    options
                ),
        },
        server: { initAfterDatabaseReady: unused, jwtSecret: null, getLoadedMonitorType: unused },
        backgroundJobs: { start: unused, stop: unused },
        store,
        sqlitePath,
        disableFrameSameOrigin: false,
    });
}

/** The connection as the runtime of the server owns it, over a store that the test watches. */
function connectionTo(store: Store, dataPaths: DataPaths) {
    const connection = makeDatabaseConnection({
        store,
        sqlitePath: dataPaths.sqlitePath,
        template: Effect.die(new Error("The database exists")),
        upgrade: Effect.void,
        testMode: true,
    });
    return {
        connection,
        close: () => Effect.runPromise(connection.close),
        snapshotConnection: { isOpen: () => store.isOpen(), open: connection.open, close: connection.close },
        runtime: {
            runPromise: <A, E>(effect: Effect.Effect<A, E, KumaDatabase>) =>
                Effect.runPromise(Effect.provideService(effect, KumaDatabase, connection)),
        },
    };
}

/** What the monitors get when they start. */
interface Io {
    readonly name: string;
}

/** A monitor that tells `watch` when it starts and stops. */
class WatchedMonitor extends LoadedMonitor {
    constructor(
        id: number,
        readonly watch: { start(monitor: WatchedMonitor, io: Io): void; stop(monitor: WatchedMonitor): void }
    ) {
        super(monitorOf({ id }));
    }
}

/** The services of the server for these monitors, all of them started. */
async function runtimeWithMonitors({ connection }: Connection, monitors: Array<WatchedMonitor>, io: Io) {
    const store = { ...createFakeStore(), getAll: async () => monitors.map(({ id }) => ({ id })) };
    const find = (isWanted: (monitor: LoadedMonitor) => boolean) => {
        const monitor = monitors.find(isWanted);
        if (!monitor) {
            throw new Error("There is no such monitor");
        }
        return monitor;
    };
    const runtime = ManagedRuntime.make(
        MonitorLifecycle.layer.pipe(
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provide(
                fakeRunnerLayer({
                    load: async (monitorID) => find(({ id }) => id === monitorID),
                    start: async (started) => {
                        const monitor = find((candidate) => candidate === started);
                        monitor.watch.start(monitor, io);
                    },
                    stop: async (stopped) => {
                        const monitor = find((candidate) => candidate === stopped);
                        monitor.watch.stop(monitor);
                    },
                })
            )
        )
    );
    await new MonitorLifecycleClient(runtime).reload();
    return {
        services: Effect.map(runtime.contextEffect, Context.add(KumaDatabase, connection)),
        loaded: () => runtime.runPromise(MonitorLifecycle.use(({ loaded }) => loaded)),
    };
}

function useTemporaryDatabase() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-lifecycle-"));
    temporaryDirectories.push(directory);
    return dataPathsIn(directory);
}

beforeEach(() => {
    scheduledJobs = [];
});

afterEach(() => {
    stopBackgroundJobs(scheduledJobs);
    for (const directory of temporaryDirectories.splice(0)) {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

const coordinatorOf = (gate: Partial<DatabaseMaintenance["Service"]>) =>
    makeGate(ManagedRuntime.make(Layer.mock(DatabaseMaintenance, gate)));

describe("database lifecycle wiring", () => {
    test("schedules job SQL through the coordinator without changing ordering", async () => {
        const { FakeCron, run } = makeFakeCron();
        const sql: Array<string> = [];
        const store = storeOf({
            exec: async (statement) => {
                sql.push(statement);
            },
        });
        let coordinated = 0;
        const coordinator = coordinatorOf({
            run: (work) =>
                Effect.suspend(() => {
                    coordinated++;
                    return work;
                }),
        });

        scheduleBackgroundJobs(coordinator, "UTC", sqliteRuntime(store), FakeCron, scheduledJobs);
        await run("incremental-vacuum");

        expect(coordinated).toBe(1);
        expect(sql).toEqual(["PRAGMA incremental_vacuum(200)", "PRAGMA wal_checkpoint(PASSIVE)"]);
    });

    test("schedules in-process Bun cron jobs that can be stopped", () => {
        const store = storeOf({ exec: async () => {} });
        const coordinator = coordinatorOf({ run: (work) => work, maintain: (work) => work });

        scheduledJobs = scheduleBackgroundJobs(coordinator, "UTC", sqliteRuntime(store));
        expect(scheduledJobs).toHaveLength(2);
        expect(typeof scheduledJobs[0]?.stop).toBe("function");
        stopBackgroundJobs(scheduledJobs);
        expect(scheduledJobs).toHaveLength(0);
    });

    test("a job that was registered stops if the next one cannot be", () => {
        const events: Array<string> = [];
        class LimitedCron {
            constructor(_interval: string, { name }: { name: string }) {
                if (events.length === 1) {
                    throw new Error("no second job");
                }
                events.push(`start ${name}`);
            }

            stop() {
                events.push("stop");
            }
        }
        expect(() => scheduleBackgroundJobs(coordinatorOf({}), "UTC", sqliteRuntime(storeOf({})), LimitedCron)).toThrow(
            "no second job"
        );
        expect(events).toEqual(["start clear-old-data", "stop"]);
    });

    test("wires the database socket handler to its injected store", async () => {
        const handlers = new Map<string, (...args: Array<unknown>) => Promise<void>>();
        const socket = {
            userID: 1,
            on: (event: string, handler: (...args: Array<unknown>) => Promise<void>) => {
                handlers.set(event, handler);
            },
        };
        const sql: Array<string> = [];
        const store = storeOf({
            exec: async (statement) => {
                sql.push(statement);
            },
        });
        databaseSocketHandler(socket, connectionTo(store, { sqlitePath: "unused" }).runtime);
        const shrink = handlers.get("shrinkDatabase");
        if (!shrink) {
            throw new Error("Nothing handles shrinkDatabase");
        }
        let response: unknown;

        await shrink((result: unknown) => {
            response = result;
        });

        expect(response).toHaveProperty("ok", true);
        expect(sql).toEqual(["VACUUM"]);
    });

    test("wires HTTP dispatch through the coordinator", async () => {
        const calls: Array<string> = [];
        const record =
            (name: string) =>
            <A, E, R>(work: Effect.Effect<A, E, R>) =>
                Effect.suspend(() => {
                    calls.push(name);
                    return work;
                });
        const gate = Layer.mock(DatabaseMaintenance, { run: record("run"), maintain: record("maintain") });
        const fetchHandler = answerWith({ gate });
        const response = await fetchHandler(new Request("http://localhost/"));

        expect(response?.status).toBe(302);
        expect(calls).toEqual(["run"]);
    });

    test("closes through the injected store after checkpointing WAL", async () => {
        const calls: Array<Array<string>> = [];
        const store = storeOf({
            exec: async (sql) => {
                calls.push(["exec", sql]);
            },
            close: async () => {
                calls.push(["close"]);
            },
            isOpen: () => true,
        });

        await connectionTo(store, { sqlitePath: "unused" }).close();

        expect(calls).toEqual([["exec", "PRAGMA wal_checkpoint(TRUNCATE)"], ["close"]]);
    });

    test("keeps incremental vacuum and WAL checkpoint ordering on the injected store", async () => {
        const calls: Array<string> = [];
        const store = storeOf({
            exec: async (sql) => {
                calls.push(sql);
            },
        });

        await sqliteRuntime(store).runPromise(incrementalVacuum);

        expect(calls).toEqual(["PRAGMA incremental_vacuum(200)", "PRAGMA wal_checkpoint(PASSIVE)"]);
    });
});

describe("database maintenance coordination", () => {
    test("snapshot waits for an active job and gates a new HTTP request until copy completes", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        fs.writeFileSync(databasePath, "database");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const { FakeCron, run } = makeFakeCron();
        const activeStarted = deferred();
        const releaseActive = deferred();
        const copyStarted = deferred();
        const releaseCopy = deferred();
        let copyHasStarted = false;
        let newWorkFinished = false;
        const originalExec = store.exec;
        store.exec = async (sql) => {
            if (sql === "PRAGMA incremental_vacuum(200)") {
                activeStarted.resolve();
                await releaseActive.promise;
            }
            return originalExec(sql);
        };
        scheduleBackgroundJobs(coordinator, "UTC", sqliteRuntime(store), FakeCron, scheduledJobs);
        const fetchHandler = answerWith({ gate: gateOf(coordinator) });

        const active = run("incremental-vacuum");
        await activeStarted.promise;
        const snapshot = takeSqliteSnapshot(
            connectionTo(store, dataPaths),
            dataPaths,
            coordinator,
            { stop: async () => {}, reload: async () => {} },
            async (source, destination) => {
                copyHasStarted = true;
                copyStarted.resolve();
                await releaseCopy.promise;
                fs.cpSync(source, destination);
            }
        );
        const newWork = fetchHandler(new Request("http://localhost/")).then((response) => {
            newWorkFinished = true;
            return response;
        });

        await Bun.sleep(0);
        expect(copyHasStarted).toBe(false);
        expect(newWorkFinished).toBe(false);
        releaseActive.resolve();
        await copyStarted.promise;
        await Bun.sleep(0);
        expect(newWorkFinished).toBe(false);

        releaseCopy.resolve();
        const [, , response] = await Promise.all([active, snapshot, newWork]);
        expect(response?.status).toBe(302);
    });

    test("take copy failure reconnects the same store and resumes gated work", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        fs.writeFileSync(databasePath, "database");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const runtimeCalls: Array<string> = [];

        await expect(
            takeSqliteSnapshot(
                connectionTo(store, dataPaths),
                dataPaths,
                coordinator,
                {
                    stop: async () => runtimeCalls.push("stop"),
                    reload: async () => runtimeCalls.push("reload"),
                },
                () => {
                    throw new Error("copy failed");
                }
            )
        ).rejects.toThrow("Unable to copy SQLite DB");

        expect(store.isOpen()).toBe(true);
        expect(store.calls.map(([name]) => name)).toEqual(["exec", "close", "connect"]);
        expect(runtimeCalls).toEqual(["stop", "reload"]);
        expect(await coordinator.run(() => "resumed")).toBe("resumed");
    });

    for (const copyFails of [false, true]) {
        test(`take waits for an active monitor write and resumes runtime after copy ${copyFails ? "failure" : "success"}`, async () => {
            const dataPaths = useTemporaryDatabase();
            const databasePath = dataPaths.sqlitePath;
            fs.writeFileSync(databasePath, "database");
            const store = createFakeStore();
            const coordinator = makeMaintenanceGate();
            const monitorStarted = deferred();
            const releaseMonitor = deferred();
            const events: Array<string> = [];
            const activeMonitor = (async () => {
                events.push("monitor-start");
                monitorStarted.resolve();
                await releaseMonitor.promise;
                events.push("monitor-write");
                await store.exec("INSERT INTO heartbeat");
            })();
            const originalClose = store.close;
            store.close = async () => {
                events.push("close");
                await originalClose();
            };
            const originalConnect = store.connect;
            store.connect = async (options) => {
                events.push("connect");
                await originalConnect(options);
            };
            const runtime = {
                stop: async () => {
                    events.push("runtime-stop");
                    await activeMonitor;
                    events.push("runtime-stopped");
                },
                reload: async () => events.push("runtime-reload"),
            };

            await monitorStarted.promise;
            const outcome = takeSqliteSnapshot(
                connectionTo(store, dataPaths),
                dataPaths,
                coordinator,
                runtime,
                (source, destination) => {
                    events.push("copy");
                    if (copyFails) {
                        throw new Error("copy failed");
                    }
                    fs.cpSync(source, destination);
                }
            ).then(
                () => null,
                (error: unknown) => error
            );

            await Bun.sleep(0);
            expect(store.calls.some(([name]) => name === "close")).toBe(false);
            releaseMonitor.resolve();
            const error = await outcome;

            if (copyFails) {
                expect(error).toBeInstanceOf(Error);
                expect(error).toHaveProperty("message", "Unable to copy SQLite DB.");
            } else {
                expect(error).toBeNull();
            }
            expect(events).toEqual([
                "monitor-start",
                "runtime-stop",
                "monitor-write",
                "runtime-stopped",
                "close",
                "copy",
                "connect",
                "runtime-reload",
            ]);
            expect(store.isOpen()).toBe(true);
        });
    }

    test("restore success reconnects the same store and resumes work", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        createSnapshotDatabase(databasePath, "current");
        createSnapshotDatabase(`${databasePath}.e2e-snapshot`, "snapshot");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const runtimeCalls: Array<string> = [];

        await restoreSqliteSnapshot(connectionTo(store, dataPaths), dataPaths, coordinator, {
            stop: async () => runtimeCalls.push("stop"),
            reload: async () => runtimeCalls.push("reload"),
        });

        expect(readMarker(databasePath)).toBe("snapshot");
        expect(store.isOpen()).toBe(true);
        expect(runtimeCalls).toEqual(["stop", "reload"]);
        expect(await coordinator.run(() => "resumed")).toBe("resumed");
    });

    test("restore failure rolls back, reconnects and resumes work", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        createSnapshotDatabase(databasePath, "current");
        createSnapshotDatabase(`${databasePath}.e2e-snapshot`, "snapshot");
        const store = createFakeStore({ failConnectCalls: [1] });
        const coordinator = makeMaintenanceGate();
        const runtimeCalls: Array<string> = [];

        await expect(
            restoreSqliteSnapshot(connectionTo(store, dataPaths), dataPaths, coordinator, {
                stop: async () => runtimeCalls.push("stop"),
                reload: async () => runtimeCalls.push("reload"),
            })
        ).rejects.toThrow("connect failed 1");

        expect(readMarker(databasePath)).toBe("current");
        expect(store.isOpen()).toBe(true);
        expect(store.calls.filter(([name]) => name === "connect")).toHaveLength(2);
        expect(runtimeCalls).toEqual(["stop", "stop", "reload"]);
        expect(await coordinator.run(() => "resumed")).toBe("resumed");
    });

    test("take reports a database that cannot be opened again, and leaves the runtime stopped", async () => {
        const dataPaths = useTemporaryDatabase();
        fs.writeFileSync(dataPaths.sqlitePath, "database");
        const store = createFakeStore({ failConnectCalls: [1] });
        const coordinator = makeMaintenanceGate();
        const runtimeCalls: Array<string> = [];

        const error = await errorOf(
            takeSqliteSnapshot(
                connectionTo(store, dataPaths),
                dataPaths,
                coordinator,
                {
                    stop: async () => runtimeCalls.push("stop"),
                    reload: async () => runtimeCalls.push("reload"),
                },
                () => {
                    throw new Error("copy failed");
                }
            )
        );

        expect(error.message).toBe("Snapshot copy and recovery failed");
        expect(messagesOf(error)).toEqual(["Unable to copy SQLite DB.", expect.stringContaining("connect failed 1")]);
        expect(runtimeCalls).toEqual(["stop"]);
        expect(await coordinator.run(() => "resumed")).toBe("resumed");
    });

    test("restore reports every failure of its recovery, and the old database is back", async () => {
        const dataPaths = useTemporaryDatabase();
        const { sqlitePath } = dataPaths;
        createSnapshotDatabase(sqlitePath, "current");
        createSnapshotDatabase(`${sqlitePath}.e2e-snapshot`, "snapshot");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const { snapshotConnection } = connectionTo(store, dataPaths);
        const snapshot = makeDatabaseSnapshot({ sqlitePath, connection: snapshotConnection });
        let starts = 0;

        const error = await errorOf(
            coordinator.runtime.runPromise(
                snapshot.restore({
                    stop: Effect.void,
                    start: Effect.suspend(() => {
                        starts += 1;
                        return Effect.fail(new SnapshotError({ message: `start failed ${starts}` }));
                    }),
                })
            )
        );

        expect(error.message).toBe("Snapshot restore and recovery failed");
        expect(messagesOf(error)).toEqual(["start failed 1", "start failed 2"]);
        expect(readMarker(sqlitePath)).toBe("current");
        expect(store.isOpen()).toBe(true);
        expect(fs.readdirSync(path.dirname(sqlitePath)).filter((name) => /restore|backup/.test(name))).toEqual([]);
        expect(snapshot.phase()).toBe("idle");
        expect(await coordinator.run(() => "resumed")).toBe("resumed");
    });

    test("persistent checkpoint failure keeps the original store open and resumes runtime", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        createSnapshotDatabase(databasePath, "current");
        createSnapshotDatabase(`${databasePath}.e2e-snapshot`, "snapshot");
        const checkpointError = new Error("checkpoint failed");
        const store = createFakeStore({
            failExec: (sql) => (sql === "PRAGMA wal_checkpoint(TRUNCATE)" ? checkpointError : null),
        });
        const coordinator = makeMaintenanceGate();
        const runtimeCalls: Array<string> = [];

        const error = await errorOf(
            restoreSqliteSnapshot(connectionTo(store, dataPaths), dataPaths, coordinator, {
                stop: async () => runtimeCalls.push("stop"),
                reload: async () => runtimeCalls.push("reload"),
            })
        );

        expect(error.cause).toBe(checkpointError);
        expect(readMarker(databasePath)).toBe("current");
        expect(store.isOpen()).toBe(true);
        expect(store.calls).toEqual([["exec", "PRAGMA wal_checkpoint(TRUNCATE)"]]);
        expect(runtimeCalls).toEqual(["stop", "stop", "reload"]);
        expect(await coordinator.run(() => store)).toBe(store);
    });

    test("concurrent take and restore serialize", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        createSnapshotDatabase(databasePath, "current");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const copyStarted = deferred();
        const releaseCopy = deferred();
        const events: Array<string> = [];

        const take = takeSqliteSnapshot(
            connectionTo(store, dataPaths),
            dataPaths,
            coordinator,
            {
                stop: async () => events.push("take-stop"),
                reload: async () => events.push("take-reload"),
            },
            async (source, destination) => {
                events.push("take-copy-start");
                copyStarted.resolve();
                await releaseCopy.promise;
                fs.cpSync(source, destination);
                events.push("take-copy-end");
            }
        );
        await copyStarted.promise;
        const restore = restoreSqliteSnapshot(connectionTo(store, dataPaths), dataPaths, coordinator, {
            stop: async () => events.push("restore-stop"),
            reload: async () => events.push("restore-reload"),
        });

        await Bun.sleep(0);
        expect(events).toEqual(["take-stop", "take-copy-start"]);
        releaseCopy.resolve();
        await Promise.all([take, restore]);
        expect(events).toEqual([
            "take-stop",
            "take-copy-start",
            "take-copy-end",
            "take-reload",
            "restore-stop",
            "restore-reload",
        ]);
    });

    for (const copyFails of [false, true]) {
        test(`the default HTTP snapshot runtime preserves paused monitors after copy ${copyFails ? "failure" : "success"}`, async () => {
            const dataPaths = useTemporaryDatabase();
            const databasePath = dataPaths.sqlitePath;
            fs.writeFileSync(databasePath, "database");
            if (copyFails) {
                fs.mkdirSync(`${databasePath}.e2e-snapshot`);
            }

            const store = createFakeStore();
            const coordinator = makeMaintenanceGate();
            const calls: Array<Array<unknown>> = [];
            const io = { name: "io" };
            const runningMonitor = new WatchedMonitor(1, {
                stop(monitor) {
                    calls.push(["stop", monitor]);
                    monitor.isStop = true;
                },
                start(monitor, runtimeIO) {
                    calls.push(["start", monitor, runtimeIO]);
                    monitor.isStop = false;
                },
            });
            runningMonitor.isStop = false;
            const pausedMonitor = new WatchedMonitor(2, {
                stop(monitor) {
                    calls.push(["paused-stop", monitor]);
                },
                start(monitor) {
                    calls.push(["paused-start", monitor]);
                    monitor.isStop = false;
                },
            });
            pausedMonitor.isStop = true;
            const appRuntime = await runtimeWithMonitors(
                connectionTo(store, dataPaths),
                [runningMonitor, pausedMonitor],
                io
            );
            pausedMonitor.isStop = true;
            calls.length = 0;
            const fetchHandler = answerWith({
                gate: gateOf(coordinator),
                answerSnapshot: snapshotRoutes(appRuntime, coordinator, store, dataPaths),
            });

            const request = fetchHandler(new Request("http://localhost/_e2e/take-sqlite-snapshot"));
            if (copyFails) {
                await expect(request).rejects.toThrow("Unable to copy SQLite DB.");
            } else {
                expect((await request)?.status).toBe(200);
            }

            expect(calls).toEqual([
                ["stop", runningMonitor],
                ["start", runningMonitor, io],
            ]);
            expect(await appRuntime.loaded()).toEqual([runningMonitor, pausedMonitor]);
            expect(runningMonitor.isStop).toBe(false);
            expect(pausedMonitor.isStop).toBe(true);
            expect(store.isOpen()).toBe(true);
        });
    }

    test("the HTTP maintenance request is not counted as in-flight work", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        fs.writeFileSync(databasePath, "database");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const runtimeCalls: Array<string> = [];
        const io = { name: "io" };
        const watched = new WatchedMonitor(1, {
            stop(monitor) {
                runtimeCalls.push("stop");
                monitor.isStop = true;
            },
            start(monitor, runtimeIO) {
                runtimeCalls.push(runtimeIO === io ? "start" : "wrong-io");
                monitor.isStop = false;
            },
        });
        const appRuntime = await runtimeWithMonitors(connectionTo(store, dataPaths), [watched], io);
        runtimeCalls.length = 0;
        const fetchHandler = answerWith({
            gate: gateOf(coordinator),
            answerSnapshot: snapshotRoutes(appRuntime, coordinator, store, dataPaths),
        });

        const response = await Promise.race([
            fetchHandler(new Request("http://localhost/_e2e/take-sqlite-snapshot")),
            Bun.sleep(1000).then(() => {
                throw new Error("maintenance request deadlocked");
            }),
        ]);

        expect(response?.status).toBe(200);
        expect(store.isOpen()).toBe(true);
        expect(runtimeCalls).toEqual(["stop", "start"]);
    });
});
