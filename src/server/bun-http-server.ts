// @ts-nocheck
"use strict";

import fs from "fs";
import * as Option from "effect/Option";
import { Database as SQLiteDatabase } from "bun:sqlite";
import { isDev } from "@/server/runtime-flags";
import { log } from "@/server/logger";
import { Realtime } from "@/server/realtime";
import { printServerUrls } from "@/server/server-urls";
import { KumaDatabase } from "@/server/services/kuma-database";
import { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { DataPaths } from "@/server/services/data-directory";
import type { SQLiteStoreContract } from "@/server/sqlite-store";
import type { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { SessionRepository } from "@/server/repositories/sessions";
import { handleApiRequest } from "@/server/routers/api-router";
import { handleFrontendRequest } from "@/server/routers/frontend-router";
import { jsonResponse, redirectResponse, textResponse } from "@/server/bun-response";

function validateSqliteSnapshot(snapshotPath) {
    const db = new SQLiteDatabase(snapshotPath, { strict: true });
    try {
        const check = db.query("PRAGMA quick_check").get();
        if (Object.values(check || {})[0] !== "ok") {
            throw new Error("Snapshot failed SQLite integrity validation.");
        }
        const requiredTables = db
            .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('monitor', 'setting', 'user')")
            .all();
        if (requiredTables.length !== 3) {
            throw new Error("Snapshot is not an iglo.monitor database.");
        }
        if (db.query("PRAGMA foreign_key_check").all().length > 0) {
            throw new Error("Snapshot failed foreign-key validation.");
        }
    } finally {
        db.close();
        fs.rmSync(`${snapshotPath}-shm`, { force: true });
        fs.rmSync(`${snapshotPath}-wal`, { force: true });
    }
}

async function stopRuntimeForSnapshot(server, monitors, settings, heartbeatData, backgroundJobs) {
    backgroundJobs.stop();
    for (const maintenance of Object.values(server.maintenanceList)) {
        maintenance.stop();
    }
    await monitors.unload();
    await server.getLoadedMonitorType("real-browser")?.resetChrome();
    server.maintenanceList = {};
    await heartbeatData.reset();
    await settings.clearCache();
}

async function reloadRuntimeAfterSnapshot(server, monitors, settings, backgroundJobs, appRuntime) {
    await settings.clearCache();
    const jwtSecret = await appRuntime.runPromise(SessionRepository.use(({ secret }) => secret));
    server.jwtSecret = jwtSecret?.value || null;
    await server.initAfterDatabaseReady();

    await monitors.reload();
    await backgroundJobs.start();
}

function createSnapshotMonitorRuntime(monitors) {
    let resume = null;

    return {
        async stop() {
            resume = await monitors.suspend();
        },
        async reload() {
            const startAgain = resume;
            resume = null;
            await startAgain?.();
        },
    };
}

/** The connection that the runtime owns, as the snapshot routes use it. */
interface SnapshotConnection {
    isOpen(): boolean;
    open(): Promise<void>;
    close(): Promise<void>;
}

const snapshotConnection = (store: SQLiteStoreContract, appRuntime): SnapshotConnection => ({
    isOpen: () => store.isOpen(),
    open: () => appRuntime.runPromise(KumaDatabase.use(({ open }) => open)),
    close: () => appRuntime.runPromise(KumaDatabase.use(({ close }) => close)),
});

async function takeSqliteSnapshot(
    connection: SnapshotConnection,
    dataPaths: DataPaths,
    databaseMaintenance: DatabaseMaintenanceCoordinator,
    runtime,
    copySnapshot = fs.cpSync,
    snapshotState = { phase: "idle" }
) {
    return databaseMaintenance.maintain(async () => {
        let operationError;
        let runtimeStopped = false;
        snapshotState.phase = "quiescing";
        try {
            try {
                runtimeStopped = true;
                await runtime.stop();
                await connection.close();
                snapshotState.phase = "copying";
                try {
                    await copySnapshot(dataPaths.sqlitePath, `${dataPaths.sqlitePath}.e2e-snapshot`);
                } catch (error) {
                    throw new Error("Unable to copy SQLite DB.", { cause: error });
                }
            } catch (error) {
                operationError = error;
            }

            const recoveryErrors = [];
            try {
                if (!connection.isOpen()) {
                    await connection.open();
                }
            } catch (recoveryError) {
                recoveryErrors.push(recoveryError);
            }

            if (runtimeStopped && connection.isOpen()) {
                snapshotState.phase = "rehydrating";
                try {
                    await runtime.reload();
                } catch (recoveryError) {
                    recoveryErrors.push(recoveryError);
                }
            }

            if (recoveryErrors.length) {
                throw new AggregateError(
                    operationError ? [operationError, ...recoveryErrors] : recoveryErrors,
                    "Snapshot copy and recovery failed"
                );
            }

            if (operationError) {
                throw operationError;
            }
        } finally {
            snapshotState.phase = "idle";
        }
    });
}

async function restoreSqliteSnapshot(
    server,
    store: SQLiteStoreContract,
    connection: SnapshotConnection,
    dataPaths: DataPaths,
    databaseMaintenance: DatabaseMaintenanceCoordinator,
    runtime = null,
    settings,
    heartbeatData,
    backgroundJobs,
    snapshotState = { phase: "idle" },
    appRuntime
) {
    const monitors = new MonitorLifecycleClient(appRuntime);
    runtime ||= {
        stop: () => stopRuntimeForSnapshot(server, monitors, settings, heartbeatData, backgroundJobs),
        reload: () => reloadRuntimeAfterSnapshot(server, monitors, settings, backgroundJobs, appRuntime),
    };
    return databaseMaintenance.maintain(async () => {
        const snapshotPath = `${dataPaths.sqlitePath}.e2e-snapshot`;
        if (!fs.existsSync(snapshotPath)) {
            throw new Error("Snapshot doesn't exist.");
        }

        const suffix = crypto.randomUUID();
        const restorePath = `${dataPaths.sqlitePath}.e2e-restore-${suffix}`;
        const backupPath = `${dataPaths.sqlitePath}.e2e-backup-${suffix}`;
        let backupCreated = false;
        let runtimeStopped = false;

        snapshotState.phase = "validating";
        try {
            fs.copyFileSync(snapshotPath, restorePath);
            validateSqliteSnapshot(restorePath);

            snapshotState.phase = "quiescing";
            runtimeStopped = true;
            await runtime.stop();
            snapshotState.phase = "restoring";
            await connection.close();
            fs.renameSync(dataPaths.sqlitePath, backupPath);
            backupCreated = true;
            fs.renameSync(restorePath, dataPaths.sqlitePath);
            await connection.open();

            snapshotState.phase = "rehydrating";
            await runtime.reload();
            fs.rmSync(backupPath, { force: true });
            backupCreated = false;
        } catch (error) {
            if (!runtimeStopped) {
                throw error;
            }

            const recoveryErrors = [];
            try {
                await runtime.stop();
            } catch (recoveryError) {
                recoveryErrors.push(recoveryError);
            }

            let canRollback = true;
            if (backupCreated && connection.isOpen()) {
                try {
                    await connection.close();
                } catch (recoveryError) {
                    recoveryErrors.push(recoveryError);
                    canRollback = false;
                }
            }

            if (backupCreated && canRollback) {
                try {
                    fs.rmSync(dataPaths.sqlitePath, { force: true });
                    fs.renameSync(backupPath, dataPaths.sqlitePath);
                    backupCreated = false;
                } catch (recoveryError) {
                    recoveryErrors.push(recoveryError);
                }
            }

            if (!connection.isOpen()) {
                try {
                    await connection.open();
                } catch (recoveryError) {
                    recoveryErrors.push(recoveryError);
                }
            }

            if (connection.isOpen()) {
                try {
                    await runtime.reload();
                } catch (recoveryError) {
                    recoveryErrors.push(recoveryError);
                }
            }

            if (recoveryErrors.length) {
                throw new AggregateError([error, ...recoveryErrors], "Snapshot restore and recovery failed");
            }

            throw error;
        } finally {
            fs.rmSync(restorePath, { force: true });
            snapshotState.phase = "idle";
        }
    });
}

/**
 * Bun gives a request without a usable host name only its path as URL. HTTP/1.0 allows a request without any host name,
 * and some health checks send one. Null if there is a host name that cannot be used.
 */
function withUsableURL(request: Request) {
    if (URL.canParse(request.url)) {
        return request;
    }
    return request.headers.has("host") ? null : new Request(`http://localhost${request.url}`, request);
}

function isSnapshotControlRequest(request) {
    if (request.method !== "GET") {
        return false;
    }
    return ["/_e2e/sqlite-snapshot-state", "/_e2e/take-sqlite-snapshot", "/_e2e/restore-sqlite-snapshot"].includes(
        new URL(request.url).pathname
    );
}

async function handleDevRequest(
    request,
    server,
    store: SQLiteStoreContract,
    dataPaths: DataPaths,
    databaseMaintenance: DatabaseMaintenanceCoordinator,
    snapshotRuntime,
    settings,
    heartbeatData,
    backgroundJobs,
    snapshotState,
    appRuntime,
    disableFrameSameOrigin,
    development = isDev
) {
    if (!development) {
        return null;
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/_e2e/sqlite-snapshot-state") {
        return jsonResponse({ phase: snapshotState.phase }, { disableFrameSameOrigin });
    }

    if (request.method === "GET" && url.pathname === "/_e2e/take-sqlite-snapshot") {
        await takeSqliteSnapshot(
            snapshotConnection(store, appRuntime),
            dataPaths,
            databaseMaintenance,
            snapshotRuntime,
            fs.cpSync,
            snapshotState
        );

        return textResponse("Snapshot taken.", { disableFrameSameOrigin });
    }

    if (request.method === "GET" && url.pathname === "/_e2e/restore-sqlite-snapshot") {
        await restoreSqliteSnapshot(
            server,
            store,
            snapshotConnection(store, appRuntime),
            dataPaths,
            databaseMaintenance,
            null,
            settings,
            heartbeatData,
            backgroundJobs,
            snapshotState,
            appRuntime
        );

        return textResponse("Snapshot restored.", { disableFrameSameOrigin });
    }

    return null;
}

function createBunFetchHandler({
    server,
    store,
    dataPaths,
    databaseMaintenance,
    heartbeatData,
    backgroundJobs,
    appRuntime,
    disableFrameSameOrigin,
    settings,
    development = isDev,
    snapshotRuntime = createSnapshotMonitorRuntime(new MonitorLifecycleClient(appRuntime)),
}) {
    const snapshotState = { phase: "idle" };
    const fetch = async function (request, bunServer) {
        const url = new URL(request.url);

        if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            const peer = bunServer.requestIP(request)?.address ?? "";
            const data = Option.getOrUndefined(
                await appRuntime.runPromise(Realtime.use((realtime) => realtime.accept(request, peer)))
            );
            if (data && bunServer.upgrade(request, { data })) {
                return undefined;
            }
            return textResponse("WebSocket upgrade rejected.", {
                status: 403,
                disableFrameSameOrigin,
            });
        }

        if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/") {
            return redirectResponse("/dashboard", { disableFrameSameOrigin });
        }

        const devResponse = await handleDevRequest(
            request,
            server,
            store,
            dataPaths,
            databaseMaintenance,
            snapshotRuntime,
            settings,
            heartbeatData,
            backgroundJobs,
            snapshotState,
            disableFrameSameOrigin,
            development
        );
        if (devResponse) {
            return devResponse;
        }

        const apiResponse = await handleApiRequest(request, {
            runtime: appRuntime,
            disableFrameSameOrigin,
        });
        if (apiResponse) {
            return apiResponse;
        }

        const frontendResponse = await handleFrontendRequest(request, { runtime: appRuntime, disableFrameSameOrigin });
        if (frontendResponse) {
            return frontendResponse;
        }

        return textResponse("Not found.", { status: 404, disableFrameSameOrigin });
    };

    return async function gatedFetch(received, bunServer) {
        const request = withUsableURL(received);
        if (request === null) {
            return textResponse("The request has no usable host name.", { status: 400, disableFrameSameOrigin });
        }
        if (development && isSnapshotControlRequest(request)) {
            return handleDevRequest(
                request,
                server,
                store,
                dataPaths,
                databaseMaintenance,
                snapshotRuntime,
                settings,
                heartbeatData,
                backgroundJobs,
                snapshotState,
                appRuntime,
                disableFrameSameOrigin,
                development
            );
        }

        return databaseMaintenance.run(() => fetch(request, bunServer));
    };
}

function listenWithBunServe({
    server,
    store,
    dataPaths,
    databaseMaintenance,
    heartbeatData,
    backgroundJobs,
    appRuntime,
    settings,
    hostname,
    port,
    tls,
    disableFrameSameOrigin,
}) {
    const bunServer = Bun.serve({
        hostname,
        port,
        tls,
        fetch: createBunFetchHandler({
            server,
            store,
            dataPaths,
            databaseMaintenance,
            heartbeatData,
            backgroundJobs,
            appRuntime,
            settings,
            disableFrameSameOrigin,
        }),
        websocket: {
            open(ws) {
                appRuntime.runFork(Realtime.use((realtime) => realtime.open(ws)));
            },
            message(ws, message) {
                appRuntime.runFork(Realtime.use((realtime) => realtime.receive(ws, message)));
            },
            close(ws) {
                server.io.remove(ws);
            },
        },
        error(error) {
            log.error("server", "Bun.serve request failed: " + error.message);
            return new Response("Internal Server Error", { status: 500 });
        },
    });

    server.bunHttpServer = bunServer;
    printServerUrls("server", bunServer.port, hostname, tls !== undefined);
    return bunServer;
}

export {
    createBunFetchHandler,
    isSnapshotControlRequest,
    listenWithBunServe,
    restoreSqliteSnapshot,
    takeSqliteSnapshot,
};
