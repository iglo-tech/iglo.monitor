// @ts-nocheck
"use strict";

import fs from "fs";
import path from "path";
import * as Option from "effect/Option";
import { Database as SQLiteDatabase } from "bun:sqlite";
import { isDev } from "@/server/runtime-flags";
import { log } from "@/server/logger";
import { Realtime } from "@/server/realtime";
import { printServerUrls } from "@/server/server-urls";
import { KumaDatabase } from "@/server/services/kuma-database";
import type { DataPaths } from "@/server/services/data-directory";
import type { SQLiteStoreContract } from "@/server/sqlite-store";
import type { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { initBackgroundJobs, stopBackgroundJobs } from "@/server/jobs";
import { handleApiRequest } from "@/server/routers/api-router";
import { applyCommonHeaders, htmlResponse, jsonResponse, redirectResponse, textResponse } from "@/server/bun-response";
import { isCompiledBinary } from "@/server/app-paths";

const MIME_TYPES = {
    ".br": "application/octet-stream",
    ".css": "text/css; charset=utf-8",
    ".gif": "image/gif",
    ".gz": "application/gzip",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".webmanifest": "application/manifest+json",
    ".webp": "image/webp",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
};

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

async function stopRuntimeForSnapshot(server, settings, heartbeatData, backgroundJobs) {
    stopBackgroundJobs(backgroundJobs);
    for (const maintenance of Object.values(server.maintenanceList)) {
        maintenance.stop();
    }
    await Promise.all(Object.values(server.monitorList).map((monitor) => monitor.stop()));
    await server.getLoadedMonitorType("real-browser")?.resetChrome();
    server.monitorList = {};
    server.maintenanceList = {};
    heartbeatData.reset();
    await settings.clearCache();
}

async function reloadRuntimeAfterSnapshot(
    server,
    store: SQLiteStoreContract,
    databaseMaintenance: DatabaseMaintenanceCoordinator,
    settings,
    heartbeatData,
    backgroundJobs,
    appRuntime
) {
    await settings.clearCache();
    const jwtSecret = await store.findOne("setting", " `key` = ? ", ["jwtSecret"]);
    server.jwtSecret = jwtSecret?.value || null;
    await server.initAfterDatabaseReady();

    const monitors = await store.find("monitor", " active = 1 ");
    for (const monitor of monitors) {
        server.monitorList[monitor.id] = monitor;
        await monitor.start(server.io, heartbeatData, server, (signal, operation) =>
            databaseMaintenance.runUnlessAborted(signal, operation)
        );
    }
    await initBackgroundJobs(store, databaseMaintenance, await server.getTimezone(), appRuntime, backgroundJobs);
}

function createSnapshotMonitorRuntime(server, heartbeatData, databaseMaintenance) {
    let runningMonitors = [];

    return {
        async stop() {
            runningMonitors = Object.values(server.monitorList).filter((monitor) => monitor.isStop === false);
            await Promise.all(runningMonitors.map((monitor) => monitor.stop()));
        },
        async reload() {
            await Promise.all(
                runningMonitors.map((monitor) =>
                    monitor.start(server.io, heartbeatData, server, (signal, operation) =>
                        databaseMaintenance.runUnlessAborted(signal, operation)
                    )
                )
            );
            runningMonitors = [];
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
    backgroundJobs = [],
    snapshotState = { phase: "idle" },
    appRuntime
) {
    runtime ||= {
        stop: () => stopRuntimeForSnapshot(server, settings, heartbeatData, backgroundJobs),
        reload: () =>
            reloadRuntimeAfterSnapshot(
                server,
                store,
                databaseMaintenance,
                settings,
                heartbeatData,
                backgroundJobs,
                appRuntime
            ),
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

function resolveRequestPath(root, requestPath) {
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(requestPath);
    } catch {
        return null;
    }

    if (decodedPath.includes("\0") || path.isAbsolute(decodedPath) || decodedPath.split(/[\\/]+/).includes("..")) {
        return null;
    }

    const resolvedRoot = path.resolve(root);
    const resolvedPath = path.resolve(resolvedRoot, decodedPath);
    if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(resolvedRoot + path.sep)) {
        return null;
    }

    return resolvedPath;
}

function acceptsEncoding(request, encoding) {
    const acceptEncoding = request.headers.get("accept-encoding") || "";
    return acceptEncoding
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .some((part) => part === encoding || part.startsWith(encoding + ";"));
}

async function pickFile(filePath, request, precompressed) {
    if (precompressed && acceptsEncoding(request, "br")) {
        const brotliFile = Bun.file(filePath + ".br");
        if (await brotliFile.exists()) {
            return {
                file: brotliFile,
                contentEncoding: "br",
            };
        }
    }

    if (precompressed && acceptsEncoding(request, "gzip")) {
        const gzipFile = Bun.file(filePath + ".gz");
        if (await gzipFile.exists()) {
            return {
                file: gzipFile,
                contentEncoding: "gzip",
            };
        }
    }

    const file = Bun.file(filePath);
    if (await file.exists()) {
        return { file };
    }

    return null;
}

async function pickEmbeddedFile(webPath, request, precompressed) {
    const { hasEmbeddedAsset, readEmbeddedAsset } = await import("@/server/embedded-assets");
    if (precompressed && acceptsEncoding(request, "br") && hasEmbeddedAsset(`${webPath}.br`)) {
        const file = await readEmbeddedAsset(`${webPath}.br`);
        if (file) {
            return { file, contentEncoding: "br" };
        }
    }

    if (precompressed && acceptsEncoding(request, "gzip") && hasEmbeddedAsset(`${webPath}.gz`)) {
        const file = await readEmbeddedAsset(`${webPath}.gz`);
        if (file) {
            return { file, contentEncoding: "gzip" };
        }
    }

    const file = await readEmbeddedAsset(webPath);
    if (file) {
        return { file };
    }

    return null;
}

async function serveFile(root, urlPathname, request, disableFrameSameOrigin, options = {}) {
    if (isCompiledBinary() && root === "dist") {
        const picked = await pickEmbeddedFile(urlPathname, request, !!options.precompressed);
        if (picked) {
            const headers = new Headers();
            const type = MIME_TYPES[path.extname(urlPathname)];
            if (type) {
                headers.set("Content-Type", type);
            }
            if (picked.contentEncoding) {
                headers.set("Content-Encoding", picked.contentEncoding);
                headers.set("Vary", "Accept-Encoding");
            }
            applyCommonHeaders(headers, disableFrameSameOrigin);
            return new Response(request.method === "HEAD" ? null : picked.file, { headers });
        }

        return null;
    }

    const filePath = resolveRequestPath(root, urlPathname);
    if (!filePath) {
        return null;
    }

    const picked = await pickFile(filePath, request, !!options.precompressed);
    if (!picked) {
        return null;
    }

    const headers = new Headers();
    const type = MIME_TYPES[path.extname(filePath)];
    if (type) {
        headers.set("Content-Type", type);
    }
    if (picked.contentEncoding) {
        headers.set("Content-Encoding", picked.contentEncoding);
        headers.set("Vary", "Accept-Encoding");
    }
    applyCommonHeaders(headers, disableFrameSameOrigin);

    return new Response(request.method === "HEAD" ? null : picked.file, { headers });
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

const appDocumentRoutes = [
    /^\/(?:index\.html|setup|empty|list|add|add-maintenance)\/?$/i,
    /^\/dashboard(?:\/[^/]+)?\/?$/i,
    /^\/(?:clone|edit)\/[^/]+\/?$/i,
    /^\/settings(?:\/(?:general|appearance|notifications|reverse-proxy|tags|monitor-history|docker-hosts|remote-browsers|security|api-keys|proxies|about))?\/?$/i,
    /^\/maintenance(?:\/(?:edit|clone)\/[^/]+)?\/?$/i,
];

function createBunFetchHandler({
    server,
    store,
    dataPaths,
    databaseMaintenance,
    heartbeatData,
    backgroundJobs = [],
    appRuntime,
    disableFrameSameOrigin,
    settings,
    development = isDev,
    snapshotRuntime = createSnapshotMonitorRuntime(server, heartbeatData, databaseMaintenance),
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
            server,
            store,
            heartbeatData,
            settings,
            disableFrameSameOrigin,
        });
        if (apiResponse) {
            return apiResponse;
        }

        if (
            (request.method === "GET" || request.method === "HEAD") &&
            appDocumentRoutes.some((route) => route.test(url.pathname))
        ) {
            return htmlResponse(server.indexHTML, { disableFrameSameOrigin });
        }

        if ((request.method === "GET" || request.method === "HEAD") && !url.pathname.endsWith(".html")) {
            const staticPath = url.pathname.slice(1);
            const staticResponse = await serveFile("dist", staticPath, request, disableFrameSameOrigin, {
                precompressed: true,
            });
            if (staticResponse) {
                return staticResponse;
            }
        }

        return textResponse("Not found.", { status: 404, disableFrameSameOrigin });
    };

    return async function gatedFetch(request, bunServer) {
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
    resolveRequestPath,
    restoreSqliteSnapshot,
    takeSqliteSnapshot,
};
