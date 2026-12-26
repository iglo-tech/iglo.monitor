// @ts-nocheck

import { dataPathsIn } from "@/server/services/data-directory";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database as BunDatabase } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBunFetchHandler } from "@/server/bun-http-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { makeDatabaseSnapshot, SnapshotError } from "@/server/database-snapshot";
import { makeSnapshotRoutes } from "@/server/snapshot-routes";
import * as Effect from "effect/Effect";
import { KumaDatabase } from "@/server/services/kuma-database";
import { makeDatabaseConnection } from "@/server/services/database-connection";
import { MonitorLifecycle, MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import { fakeRunnerLayer } from "@/../test/monitor-checks";
import { Sqlite } from "@/server/services/sqlite";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { makeMaintenanceGate as makeGate } from "../maintenance-gate";
import { scheduleBackgroundJobs, stopBackgroundJobs } from "@/server/jobs";
import { incrementalVacuum } from "@/server/jobs/incremental-vacuum";
import { databaseSocketHandler } from "@/server/socket-handlers/database-socket-handler";

const sqliteRuntime = (store) => ManagedRuntime.make(Sqlite.layerFromStore(store));

const temporaryDirectories = [];
let scheduledJobs;

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

function createFakeStore({ failConnectCalls = [], failExec } = {}) {
    let open = true;
    let connectCount = 0;
    const calls = [];
    return {
        calls,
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
    };
}

function createSnapshotDatabase(filePath, marker) {
    const db = new BunDatabase(filePath, { create: true, strict: true });
    db.run("CREATE TABLE monitor (id INTEGER PRIMARY KEY)");
    db.run('CREATE TABLE setting (id INTEGER PRIMARY KEY, "key" TEXT, value TEXT)');
    db.run("CREATE TABLE user (id INTEGER PRIMARY KEY)");
    db.run('INSERT INTO setting ("key", value) VALUES (?, ?)', ["marker", marker]);
    db.close();
}

function readMarker(filePath) {
    const db = new BunDatabase(filePath, { readonly: true, strict: true });
    try {
        return db.query('SELECT value FROM setting WHERE "key" = ?').get("marker").value;
    } finally {
        db.close();
    }
}

/** The gate for Promise code, with the runtime that owns it. */
function makeMaintenanceGate() {
    const runtime = ManagedRuntime.make(DatabaseMaintenance.layer);
    return Object.assign(makeGate(runtime), { runtime });
}

const fromPromise = (work) => Effect.promise(async () => void (await work()));
const usersOf = ({ stop, reload }) => ({ stop: fromPromise(stop), start: fromPromise(reload) });

function takeSqliteSnapshot({ snapshotConnection }, { sqlitePath }, gate, users, copy) {
    const snapshot = makeDatabaseSnapshot({ sqlitePath, connection: snapshotConnection, copy });
    return gate.runtime.runPromise(snapshot.take(usersOf(users)));
}

function restoreSqliteSnapshot({ snapshotConnection }, { sqlitePath }, gate, users) {
    const snapshot = makeDatabaseSnapshot({ sqlitePath, connection: snapshotConnection });
    return gate.runtime.runPromise(snapshot.restore(usersOf(users)));
}

/** The snapshot routes as the server has them in development. */
const snapshotRoutes = (appRuntime, gate, store, { sqlitePath }) =>
    makeSnapshotRoutes({
        runtime: {
            runPromise: (effect) =>
                appRuntime.runPromise(
                    Effect.flatMap(gate.runtime.contextEffect, (context) => Effect.provide(effect, context))
                ),
        },
        server: {},
        backgroundJobs: {},
        store,
        sqlitePath,
        disableFrameSameOrigin: false,
    });

/** The connection as the runtime of the server owns it, over a store that the test watches. */
function connectionTo(store, dataPaths) {
    const connection = makeDatabaseConnection({
        store,
        sqlitePath: dataPaths.sqlitePath,
        template: Effect.die(new Error("The database exists")),
        upgrade: Effect.void,
        testMode: true,
    });
    return {
        isOpen: () => store.isOpen(),
        open: () => Effect.runPromise(connection.open),
        close: () => Effect.runPromise(connection.close),
        snapshotConnection: { isOpen: () => store.isOpen(), open: connection.open, close: connection.close },
        runtime: {
            runPromise: (effect) => Effect.runPromise(Effect.provideService(effect, KumaDatabase, connection)),
        },
    };
}

/** The runtime of the server with these monitors, all of them started. */
async function runtimeWithMonitors(connection, monitors, io) {
    const store = { ...createFakeStore(), getAll: async () => monitors.map(({ id }) => ({ id })) };
    const runtime = ManagedRuntime.make(
        MonitorLifecycle.layer.pipe(
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provide(
                fakeRunnerLayer({
                    load: async (monitorID) => monitors.find(({ id }) => id === monitorID),
                    start: (monitor) => monitor.start(io),
                    stop: (monitor) => monitor.stop(),
                })
            )
        )
    );
    await new MonitorLifecycleClient(runtime).reload();
    return {
        runPromise: (effect) =>
            connection.runtime.runPromise(
                Effect.flatMap(runtime.contextEffect, (context) => Effect.provide(effect, context))
            ),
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

describe("database lifecycle wiring", () => {
    test("schedules job SQL through the coordinator without changing ordering", async () => {
        const callbacks = new Map();
        class FakeCron {
            constructor(_interval, options, callback) {
                callbacks.set(options.name, callback);
            }
            stop() {}
        }
        const sql = [];
        const store = { exec: async (statement) => sql.push(statement) };
        let coordinated = 0;
        const coordinator = {
            run: async (operation) => {
                coordinated++;
                return operation();
            },
        };

        scheduleBackgroundJobs(coordinator, "UTC", sqliteRuntime(store), FakeCron, scheduledJobs);
        await callbacks.get("incremental-vacuum")();

        expect(coordinated).toBe(1);
        expect(sql).toEqual(["PRAGMA incremental_vacuum(200)", "PRAGMA wal_checkpoint(PASSIVE)"]);
    });

    test("schedules in-process Bun cron jobs that can be stopped", () => {
        const store = { exec: async () => {} };
        const coordinator = {
            run: async (operation) => operation(),
            maintain: async (operation) => operation(),
        };

        scheduledJobs = scheduleBackgroundJobs(coordinator, "UTC", sqliteRuntime(store));
        expect(scheduledJobs).toHaveLength(2);
        expect(typeof scheduledJobs[0].stop).toBe("function");
        stopBackgroundJobs(scheduledJobs);
        expect(scheduledJobs).toHaveLength(0);
    });

    test("a job that was registered stops if the next one cannot be", () => {
        const events = [];
        class LimitedCron {
            constructor(_interval, { name }) {
                if (events.length === 1) {
                    throw new Error("no second job");
                }
                events.push(`start ${name}`);
            }

            stop() {
                events.push("stop");
            }
        }
        expect(() => scheduleBackgroundJobs(null, "UTC", null, LimitedCron)).toThrow("no second job");
        expect(events).toEqual(["start clear-old-data", "stop"]);
    });

    test("wires the database socket handler to its injected store", async () => {
        const handlers = {};
        const socket = {
            userID: 1,
            on: (event, handler) => {
                handlers[event] = handler;
            },
        };
        const sql = [];
        const store = { exec: async (statement) => sql.push(statement) };
        databaseSocketHandler(socket, connectionTo(store, { sqlitePath: "unused" }).runtime);
        let response;

        await handlers.shrinkDatabase((result) => {
            response = result;
        });

        expect(response.ok).toBe(true);
        expect(sql).toEqual(["VACUUM"]);
    });

    test("wires HTTP dispatch through the coordinator", async () => {
        const calls = [];
        const coordinator = {
            run: async (operation) => {
                calls.push("run");
                return operation();
            },
            maintain: async (operation) => {
                calls.push("maintain");
                return operation();
            },
        };
        const fetchHandler = createBunFetchHandler({
            databaseMaintenance: coordinator,
            disableFrameSameOrigin: false,
        });
        const response = await fetchHandler(new Request("http://localhost/"), {});

        expect(response.status).toBe(302);
        expect(calls).toEqual(["run"]);
    });

    test("closes through the injected store after checkpointing WAL", async () => {
        const calls = [];
        const store = {
            exec: async (sql) => calls.push(["exec", sql]),
            close: async () => calls.push(["close"]),
            isOpen: () => true,
        };

        await connectionTo(store, { sqlitePath: "unused" }).close();

        expect(calls).toEqual([["exec", "PRAGMA wal_checkpoint(TRUNCATE)"], ["close"]]);
    });

    test("keeps incremental vacuum and WAL checkpoint ordering on the injected store", async () => {
        const calls = [];
        const store = {
            exec: async (sql) => calls.push(sql),
        };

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
        const callbacks = new Map();
        class FakeCron {
            constructor(_interval, options, callback) {
                callbacks.set(options.name, callback);
            }
            stop() {}
        }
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
        const fetchHandler = createBunFetchHandler({
            appRuntime: connectionTo(store, dataPaths).runtime,
            databaseMaintenance: coordinator,
            disableFrameSameOrigin: false,
        });

        const active = callbacks.get("incremental-vacuum")();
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
        const newWork = fetchHandler(new Request("http://localhost/"), {}).then((response) => {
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
        expect(response.status).toBe(302);
    });

    test("take copy failure reconnects the same store and resumes gated work", async () => {
        const dataPaths = useTemporaryDatabase();
        const databasePath = dataPaths.sqlitePath;
        fs.writeFileSync(databasePath, "database");
        const store = createFakeStore();
        const coordinator = makeMaintenanceGate();
        const runtimeCalls = [];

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
            const events = [];
            const activeMonitor = (async () => {
                events.push("monitor-start");
                monitorStarted.resolve();
                await releaseMonitor.promise;
                events.push("monitor-write");
                await store.exec("INSERT INTO heartbeat");
            })();
            const originalClose = store.close.bind(store);
            store.close = async () => {
                events.push("close");
                await originalClose();
            };
            const originalConnect = store.connect.bind(store);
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
                (error) => error
            );

            await Bun.sleep(0);
            expect(store.calls.some(([name]) => name === "close")).toBe(false);
            releaseMonitor.resolve();
            const error = await outcome;

            if (copyFails) {
                expect(error).toBeInstanceOf(Error);
                expect(error.message).toBe("Unable to copy SQLite DB.");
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
        const runtimeCalls = [];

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
        const runtimeCalls = [];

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
        const runtimeCalls = [];

        const error = await takeSqliteSnapshot(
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
        ).catch((caught) => caught);

        expect(error.message).toBe("Snapshot copy and recovery failed");
        expect(error.cause.errors.map(({ message }) => message)).toEqual([
            "Unable to copy SQLite DB.",
            expect.stringContaining("connect failed 1"),
        ]);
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

        const error = await coordinator.runtime
            .runPromise(
                snapshot.restore({
                    stop: Effect.void,
                    start: Effect.suspend(() => {
                        starts += 1;
                        return Effect.fail(new SnapshotError({ message: `start failed ${starts}` }));
                    }),
                })
            )
            .catch((caught: unknown) => caught);

        expect(error.message).toBe("Snapshot restore and recovery failed");
        expect(error.cause.errors.map(({ message }) => message)).toEqual(["start failed 1", "start failed 2"]);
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
        const runtimeCalls = [];

        const error = await restoreSqliteSnapshot(connectionTo(store, dataPaths), dataPaths, coordinator, {
            stop: async () => runtimeCalls.push("stop"),
            reload: async () => runtimeCalls.push("reload"),
        }).catch((caught) => caught);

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
        const events = [];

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
            const calls = [];
            const io = {};
            const runningMonitor = {
                id: 1,
                isStop: false,
                async stop() {
                    calls.push(["stop", this]);
                    this.isStop = true;
                },
                async start(runtimeIO) {
                    calls.push(["start", this, runtimeIO]);
                    this.isStop = false;
                },
            };
            const pausedMonitor = {
                id: 2,
                isStop: true,
                async stop() {
                    calls.push(["paused-stop", this]);
                },
                async start() {
                    calls.push(["paused-start", this]);
                    this.isStop = false;
                },
            };
            const appRuntime = await runtimeWithMonitors(
                connectionTo(store, dataPaths),
                [runningMonitor, pausedMonitor],
                io
            );
            pausedMonitor.isStop = true;
            calls.length = 0;
            const fetchHandler = createBunFetchHandler({
                appRuntime,
                databaseMaintenance: coordinator,
                disableFrameSameOrigin: false,
                answerSnapshot: snapshotRoutes(appRuntime, coordinator, store, dataPaths),
            });

            const request = fetchHandler(new Request("http://localhost/_e2e/take-sqlite-snapshot"), {});
            if (copyFails) {
                await expect(request).rejects.toThrow("Unable to copy SQLite DB.");
            } else {
                expect((await request).status).toBe(200);
            }

            expect(calls).toEqual([
                ["stop", runningMonitor],
                ["start", runningMonitor, io],
            ]);
            expect(await appRuntime.runPromise(MonitorLifecycle.use(({ loaded }) => loaded))).toEqual([
                runningMonitor,
                pausedMonitor,
            ]);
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
        const runtimeCalls = [];
        const io = {};
        const monitor = {
            id: 1,
            stop: async function () {
                runtimeCalls.push("stop");
                this.isStop = true;
            },
            start: async function (runtimeIO) {
                runtimeCalls.push(runtimeIO === io ? "start" : "wrong-io");
                this.isStop = false;
            },
        };
        const appRuntime = await runtimeWithMonitors(connectionTo(store, dataPaths), [monitor], io);
        runtimeCalls.length = 0;
        const fetchHandler = createBunFetchHandler({
            appRuntime,
            databaseMaintenance: coordinator,
            disableFrameSameOrigin: false,
            answerSnapshot: snapshotRoutes(appRuntime, coordinator, store, dataPaths),
        });

        const response = await Promise.race([
            fetchHandler(new Request("http://localhost/_e2e/take-sqlite-snapshot"), {}),
            Bun.sleep(1000).then(() => {
                throw new Error("maintenance request deadlocked");
            }),
        ]);

        expect(response.status).toBe(200);
        expect(store.isOpen()).toBe(true);
        expect(runtimeCalls).toEqual(["stop", "start"]);
    });
});
