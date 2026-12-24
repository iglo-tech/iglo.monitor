// @ts-nocheck
/*
 * iglo.monitor Server
 * bun "src/server/server.ts"
 * DO NOT require("./server") in other modules, it likely creates circular dependency!
 */
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import dayjs from "dayjs";
import customParseFormat from "dayjs/plugin/customParseFormat";
import { getRuntimeInfo, isBunRuntime } from "@/server/runtime";
import { parseArgs, redactArgs } from "@/server/args";
import { sleep } from "@/util/sleep";
import { log } from "@/server/logger";
import { finishReplies } from "@/server/http-replies";
import { getRandomInt } from "@/util/random";
import { nodeEnv, setEnvironmentDefaults } from "@/server/runtime-flags";
import { createVersionChecker } from "@/server/check-version";
import { version } from "@/package-meta";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { Settings } from "@/server/settings";

import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { listenWithBunServe } from "@/server/bun-http-server";
import { ListenerTls } from "@/server/listener-tls";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { readMonitorTree } from "@/server/monitor-tree";
import { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { BackgroundJobs, scheduleBackgroundJobs } from "@/server/jobs";
import { loginRateLimiter, twoFaRateLimiter } from "@/server/rate-limiter";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { databaseSocketHandler } from "@/server/socket-handlers/database-socket-handler";
import { remoteBrowserSocketHandler } from "@/server/socket-handlers/remote-browser-socket-handler";
import { createCloudflaredRuntime } from "@/server/socket-handlers/cloudflared-socket-handler";
import { proxySocketHandler } from "@/server/socket-handlers/proxy-socket-handler";
import { dockerSocketHandler } from "@/server/socket-handlers/docker-socket-handler";
import { maintenanceSocketHandler } from "@/server/socket-handlers/maintenance-socket-handler";
import { apiKeySocketHandler } from "@/server/socket-handlers/api-key-socket-handler";
import { generalSocketHandler } from "@/server/socket-handlers/general-socket-handler";
import { chartSocketHandler } from "@/server/socket-handlers/chart-socket-handler";
import { clearSocketHandler } from "@/server/socket-handlers/clear-socket-handler";
import { authSocketHandler, clearTwoFAState } from "@/server/socket-handlers/auth-socket-handler";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";
import { settingsSocketHandler } from "@/server/socket-handlers/settings-socket-handler";
import { makeAppRuntime } from "@/server/app-runtime";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { makeRecordError } from "@/server/services/error-log";
import { errorMessage } from "@/server/services/error-message";
import { runApp } from "@/server/app-lifecycle";

console.log("Welcome to iglo.monitor");

// As the log function need to use dayjs, it should be very top
dayjs.extend(customParseFormat);

if (!isBunRuntime()) {
    console.error("Error: iglo.monitor now requires Bun. Start it with `bun src/server/server.ts`.");
    process.exit(1);
}
const runtimeInfo = getRuntimeInfo();
console.log(`Your ${runtimeInfo.name} version: ${runtimeInfo.version}`);

process.title = "iglo.monitor";

const args = parseArgs(process.argv);
log.debug("server", "Arguments");
log.debug("server", redactArgs(args));

setEnvironmentDefaults();

log.info("server", "Env: " + nodeEnv);
log.info("server", "iglo.monitor Version:", version);

// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const heartbeatData = new HeartbeatDataPlane(store);
const appRuntime = makeAppRuntime(args, { store, heartbeatData });
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const settings = new Settings(appRuntime);
const phases = Promise.withResolvers();
runApp(appRuntime, phases.promise);
const { config, dataPaths, tls, recordError } = await appRuntime
    .runPromise(
        Effect.all({
            config: AppConfig,
            dataPaths: DataDirectory.useSync(({ paths }) => paths),
            tls: ListenerTls.useSync(({ options }) => options),
            recordError: makeRecordError,
        })
    )
    // `runApp` reports the failure and ends the process.
    .catch(() => new Promise(() => {}));

log.debug("server", "Inside Container: " + config.isContainer);

if (config.bypassWebSocketOriginCheck) {
    log.warn("server", "WebSocket Origin Check: bypass");
}

if (config.warnAboutDebugInspector) {
    log.warn("server", "IGLO_MONITOR_DEBUG_INSPECTOR is not supported under Bun. Start Bun with --inspect instead.");
}

log.info("server", "Loading modules");

log.debug("server", "Importing 2FA Modules");

// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const server = new IgloMonitorServer(store, settings, config, dataPaths, recordError, appRuntime);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const databaseMaintenance = new DatabaseMaintenanceCoordinator(appRuntime);
const versionChecker = createVersionChecker(settings, config.pretendUpdateExists);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const backgroundJobs = new BackgroundJobs(
    () => server.getTimezone(),
    (timezone) => scheduleBackgroundJobs(store, databaseMaintenance, timezone, appRuntime)
);
server.backgroundJobs = backgroundJobs;
const runHeartbeatWrite = (signal, operation) => databaseMaintenance.runUnlessAborted(signal, operation);
server.io.setDatabaseMaintenanceCoordinator(databaseMaintenance);
server.io.setMaintenanceEvents(["clearEvents", "clearHeartbeats", "clearStatistics"]);
const io = server.io;
const cloudflared = createCloudflaredRuntime(io, settings);

log.debug("server", "Importing Monitor");
log.debug("server", "Importing Settings");
log.debug("server", "Importing Notification");
log.debug("server", "Importing Web-Push");
log.debug("server", "Importing Database");
log.debug("server", "Importing Background Jobs");

const { hostname, port } = config;

if (hostname) {
    log.info("server", "Custom hostname: " + hostname);
}

const authState = { needSetup: false, setupInProgress: false };

/**
 * Start the server and resolve once it listens
 * @returns {Promise<void>}
 */
async function startServer() {
    await server.loadFrontendAssets();

    await initDatabase().catch((cause: unknown) => {
        throw new Error("Failed to prepare your database: " + errorMessage(cause), { cause });
    });

    // Database should be ready now
    await server.initAfterDatabaseReady();

    log.debug("server", "Adding Bun.serve route handler");

    log.debug("server", "Adding socket handler");
    io.setConnectionInitializer(async (socket) => {
        clearTwoFAState(socket);
        socket.on("disconnect", () => clearTwoFAState(socket));

        if (authState.needSetup) {
            log.info("server", "Redirect to setup page");
            socket.emit("setup");
        }

        // ***************************
        // Public Socket API
        // ***************************

        const { afterLogin } = authSocketHandler(
            socket,
            appRuntime,
            server,
            io,
            settings,
            versionChecker,
            heartbeatData,
            authState,
            loginRateLimiter,
            twoFaRateLimiter
        );

        // ***************************
        // Auth Only API
        // ***************************

        monitorSocketHandler(
            socket,
            store,
            appRuntime,
            server,
            settings,
            heartbeatData,
            dataPaths.screenshotDir,
            runMonitorLifecycleOperation,
            startMonitor,
            startMonitorInternal,
            pauseMonitor,
            refreshMonitors
        );
        settingsSocketHandler(
            socket,
            appRuntime,
            server,
            io,
            settings,
            versionChecker,
            server.notificationProviderRegistry
        );
        clearSocketHandler(socket, heartbeatData, io, server, restartMonitor);

        cloudflared.socketHandler(socket, appRuntime);
        databaseSocketHandler(socket, appRuntime);
        proxySocketHandler(socket, appRuntime, io, server);
        dockerSocketHandler(socket, appRuntime, io, dataPaths.dockerTlsDir);
        maintenanceSocketHandler(socket, appRuntime, server);
        apiKeySocketHandler(socket, appRuntime, io);
        remoteBrowserSocketHandler(socket, appRuntime, io, server);
        generalSocketHandler(socket, server, settings, versionChecker);
        chartSocketHandler(socket, store, heartbeatData);

        log.debug("server", "added all socket handlers");

        // ***************************
        // Better do anything after added all socket handlers here
        // ***************************

        log.debug("auth", "check auto login");
        let changes;
        let user;
        do {
            changes = server.automaticLoginChanges;
            user = (await settings.get("disableAuth"))
                ? await appRuntime.runPromise(AccountRepository.use(({ first }) => first))
                : null;
        } while (changes !== server.automaticLoginChanges);
        // Nothing may wait between that check and `afterLogin`, which makes the socket part of the account.
        if (user) {
            log.info("auth", "Disabled Auth: auto login to admin");
            await afterLogin(user);
            socket.emit("autoLogin");
        } else {
            socket.emit("loginRequired");
            log.debug("auth", "need auth");
        }
    });

    log.debug("server", "Init the server");

    await server.start();

    listenWithBunServe({
        server,
        store: store,
        databaseMaintenance,
        heartbeatData,
        backgroundJobs,
        appRuntime,
        settings,
        hostname,
        port,
        tls,
        disableFrameSameOrigin: config.disableFrameSameOrigin,
        dataPaths,
    });
}

/**
 * Start the monitors and everything else that needs a listening server
 * @param {AbortSignal} stopping Aborts when the server stops, after which nothing starts any more
 * @returns {Promise<void>}
 */
async function startBackgroundWork(stopping: AbortSignal) {
    await startMonitors(stopping);
    if (stopping.aborted) {
        return;
    }

    // Put this here. Start background jobs after the db and server is ready to prevent clear up during db migration.
    await backgroundJobs.start();
    if (stopping.aborted) {
        return;
    }

    versionChecker.start();

    // Start cloudflared at the end if configured
    await cloudflared.autoStart(config.cloudflaredToken && Redacted.value(config.cloudflaredToken));
}

/**
 * Check if a given user owns a specific monitor
 * @param {number} userID ID of user to check
 * @param {number} monitorID ID of monitor to check
 * @returns {Promise<void>}
 * @throws {Error} The specified user does not own the monitor
 */
async function checkOwner(userID, monitorID) {
    let row = await store.getRow("SELECT id FROM monitor WHERE id = ? AND user_id = ? ", [monitorID, userID]);

    if (!row) {
        throw new Error("You do not own this monitor.");
    }
}

/**
 * Read what the server needs from the database, and create the session secret of a new one
 * @returns {Promise<void>}
 */
async function initDatabase() {
    const stored = await appRuntime.runPromise(SessionRepository.use(({ secret }) => secret));

    if (!stored) {
        log.info("server", "JWT secret is not found, generate one.");
        server.jwtSecret = await appRuntime.runPromise(SessionRepository.use(({ resetSecret }) => resetSecret));
        log.info("server", "Stored JWT secret into database");
    } else {
        log.debug("server", "Load JWT secret from database.");
        server.jwtSecret = stored.value;
    }

    // If there is no record in user table, it is a new iglo.monitor instance, need to setup
    if (await appRuntime.runPromise(AccountRepository.use(({ none }) => none))) {
        log.info("server", "No user, need setup");
        authState.needSetup = true;
    }
}

function runMonitorLifecycleOperation(monitorID, operation) {
    const lifecycleKey = Number(monitorID);
    if (!Number.isSafeInteger(lifecycleKey) || lifecycleKey <= 0) {
        throw new Error("Invalid monitor ID.");
    }

    const previous = server.monitorLifecycleOperations.get(lifecycleKey);
    const pending = previous ? previous.then(operation) : Promise.resolve().then(operation);
    const settled = pending.catch(() => {});
    server.monitorLifecycleOperations.set(lifecycleKey, settled);

    return pending.finally(() => {
        if (server.monitorLifecycleOperations.get(lifecycleKey) === settled) {
            server.monitorLifecycleOperations.delete(lifecycleKey);
        }
    });
}

/**
 * Start the specified monitor without acquiring the lifecycle lock.
 * @param {number} userID ID of user who owns monitor
 * @param {number} monitorID ID of monitor to start
 * @returns {Promise<void>}
 */
async function startMonitorInternal(userID, monitorID) {
    log.info("manage", `Resume Monitor: ${monitorID} User ID: ${userID}`);

    await store.exec("UPDATE monitor SET active = 1 WHERE id = ? AND user_id = ? ", [monitorID, userID]);
    await runMonitor(monitorID);
}

/**
 * Load a monitor and start it in place of the one that runs. The caller holds its lifecycle lock.
 * @param {number} monitorID ID of monitor to run
 * @param {number} firstDelay Milliseconds before the first check
 * @returns {Promise<void>}
 */
async function runMonitor(monitorID, firstDelay = 0) {
    const runningMonitor = server.monitorList[monitorID];
    if (runningMonitor) {
        await runningMonitor.stop();
    }

    // Reload only after the old scheduler has stopped, so an in-flight notification cannot
    // update the database between this read and installing the new runtime object.
    const monitor = await store.findOne("monitor", " id = ? ", [monitorID]);
    const wasDeleted = runningMonitor && server.monitorList[monitorID] !== runningMonitor;
    if (server.isShuttingDown || wasDeleted) {
        return;
    }
    server.monitorList[monitor.id] = monitor;
    await monitor.start(io, heartbeatData, server, runHeartbeatWrite, firstDelay);
}

/**
 * Tell the clients and the scheduler that a group above these monitors was paused, resumed, edited or removed.
 * A monitor that has to run again starts once its last check has ended. This does not wait for it.
 * @param {number} userID ID of user who owns the monitors
 * @param {number[]} monitorIDs IDs of the monitors below the group
 * @returns {Promise<void>}
 */
async function refreshMonitors(userID, monitorIDs) {
    if (monitorIDs.length === 0) {
        return;
    }
    await server.sendUpdateMonitorIntoList({ userID }, ...monitorIDs);

    const tree = await readMonitorTree(store);
    let firstDelay = 0;
    for (const monitorID of monitorIDs) {
        const monitor = server.monitorList[monitorID];
        if (monitor?.isStop !== false) {
            continue;
        }
        if (!tree.isRunnable(monitorID)) {
            monitor.isAsleep = true;
        } else if (monitor.isAsleep) {
            const delay = firstDelay;
            runMonitorLifecycleOperation(monitorID, async () => {
                if (server.monitorList[monitorID]?.isAsleep) {
                    await runMonitor(monitorID, delay);
                }
            }).catch((error: unknown) => log.error("monitor", error));
            firstDelay += getStartDelay();
        }
    }
}

/**
 * Milliseconds between the first checks of monitors that start together, so that they are not all sent at once.
 * @returns {number} A random delay
 */
function getStartDelay() {
    return getRandomInt(300, 1000);
}

/**
 * Start the specified monitor
 * @param {number} userID ID of user who owns monitor
 * @param {number} monitorID ID of monitor to start
 * @returns {Promise<void>}
 */
async function startMonitor(userID, monitorID) {
    const lifecycleKey = Number(monitorID);
    await checkOwner(userID, lifecycleKey);

    return runMonitorLifecycleOperation(lifecycleKey, () => startMonitorInternal(userID, lifecycleKey));
}

/**
 * Restart a given monitor
 * @param {number} userID ID of user who owns monitor
 * @param {number} monitorID ID of monitor to start
 * @returns {Promise<void>}
 */
async function restartMonitor(userID, monitorID) {
    return await startMonitor(userID, monitorID);
}

/**
 * Pause a given monitor
 * @param {number} userID ID of user who owns monitor
 * @param {number} monitorID ID of monitor to start
 * @returns {Promise<void>}
 */
async function pauseMonitor(userID, monitorID) {
    const lifecycleKey = Number(monitorID);
    await checkOwner(userID, lifecycleKey);

    return runMonitorLifecycleOperation(lifecycleKey, () => pauseMonitorInternal(userID, lifecycleKey));
}

/**
 * Pause the specified monitor without acquiring the lifecycle lock.
 * @param {number} userID ID of user who owns monitor
 * @param {number} monitorID ID of monitor to pause
 * @returns {Promise<void>}
 */
async function pauseMonitorInternal(userID, monitorID) {
    log.info("manage", `Pause Monitor: ${monitorID} User ID: ${userID}`);

    await store.exec("UPDATE monitor SET active = 0 WHERE id = ? AND user_id = ? ", [monitorID, userID]);

    if (monitorID in server.monitorList) {
        await server.monitorList[monitorID].stop();
        server.monitorList[monitorID].active = 0;
    }
}

/**
 * Resume active monitors
 * @param {AbortSignal} stopping Aborts when the server stops
 * @returns {Promise<void>}
 */
async function startMonitors(stopping: AbortSignal) {
    let list = await store.find("monitor", " active = 1 ");

    for (let monitor of list) {
        server.monitorList[monitor.id] = monitor;
    }

    for (const { id } of list) {
        if (stopping.aborted) {
            return;
        }
        try {
            await runMonitorLifecycleOperation(id, async () => {
                const monitor = server.monitorList[id];
                // A client may have paused, edited or deleted it since. Then it has stopped, runs already or is gone.
                if (monitor && monitor.isStop === undefined) {
                    await runMonitor(id);
                }
            });
        } catch (e) {
            log.error("monitor", e);
        }
        await sleep(getStartDelay());
    }
}

/**
 * Shutdown the application
 * Stops all monitors. The database is closed afterwards, with the other services.
 * @returns {Promise<void>}
 */
async function shutdownFunction() {
    log.info("server", "Shutdown requested");
    server.isShuttingDown = true;

    await server.stop();

    log.info("server", "Stopping all monitors");
    for (let id in server.monitorList) {
        let monitor = server.monitorList[id];
        await monitor.stop();
    }
    await server.getLoadedMonitorType("real-browser")?.resetChrome();
    await sleep(2000);
    backgroundJobs.stop();
    versionChecker.stop();

    // Maintenance needs the services to recover, and a reply may go through the tunnel.
    const complete = await appRuntime.runPromise(
        finishReplies(server.bunHttpServer, async () => {
            await databaseMaintenance.finish();
            server.io.disconnectAll();
        })
    );
    if (!complete) {
        log.warn("server", "Some clients did not read their reply in time");
    }
    server.bunHttpServer?.stop(true);

    await cloudflared.stop();
}

// Catch unexpected errors here
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
let unexpectedErrorHandler = (error, promise) => {
    console.trace(error);
    recordError(error);
    console.error("If you keep encountering errors, please report to https://github.com/iglo-tech/iglo.monitor/issues");
};
process.addListener("unhandledRejection", unexpectedErrorHandler);
process.addListener("uncaughtException", unexpectedErrorHandler);

phases.resolve({
    start: startServer,
    afterStart: startBackgroundWork,
    stop: shutdownFunction,
    reportError: unexpectedErrorHandler,
});
