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
import { log, writeAlways } from "@/server/logger";
import { finishReplies } from "@/server/http-replies";
import { nodeEnv, setEnvironmentDefaults } from "@/server/runtime-flags";
import { createVersionChecker } from "@/server/check-version";
import { version } from "@/package-meta";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import { Settings } from "@/server/settings";

import { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { listenWithBunServe } from "@/server/bun-http-server";
import { ListenerTls } from "@/server/listener-tls";
import { Notifications } from "@/server/notifications/notifications";
import { Realtime } from "@/server/realtime";
import { AccountRepository } from "@/server/repositories/accounts";
import { SessionRepository } from "@/server/repositories/sessions";
import { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";
import { BackgroundJobs, scheduleBackgroundJobs } from "@/server/jobs";
import { loginRateLimiter, twoFaRateLimiter } from "@/server/rate-limiter";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { checkMonitor } from "@/server/monitor-check";
import { makeAlertSender } from "@/server/alert-sender";
import { makeCertificateObserver } from "@/server/certificate-observer";
import { findDomainExpiry, makeStatsPublisher } from "@/server/stats-publisher";
import { Notification } from "@/server/notification";
import { areGroupsActive } from "@/server/monitor-tree";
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
import { tagSocketHandler } from "@/server/socket-handlers/tag-socket-handler";
import { makeAppRuntime } from "@/server/app-runtime";
import { AppConfig } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";
import { makeRecordError } from "@/server/services/error-log";
import { errorMessage } from "@/server/services/error-message";
import { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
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
const appRuntime = makeAppRuntime(args, {
    store,
    monitors: {
        load: (monitorID) => store.findOne("monitor", " id = ? ", [monitorID]),
        areGroupsActive: (monitorID) => areGroupsActive(store, monitorID),
        check: (monitor, run, signal) =>
            checkMonitor(monitor, run, signal, { io, server, heartbeatData, alerts, stats, runHeartbeatWrite }),
    },
    alerts: { deliver: (...message) => Notification.send(server.notificationProviderRegistry, ...message) },
    certificates: {
        deliver: (...message) => Notification.send(server.notificationProviderRegistry, ...message),
        rootFingerprints: async () => (await import("@/server/tls-cert")).rootCertificatesFingerprints(),
    },
    stats: {
        stats: (monitorID) => heartbeatData.stats(monitorID),
        domainExpiry: (target) => findDomainExpiry(target, settings, appRuntime),
    },
});
const alerts = makeAlertSender(appRuntime);
const stats = makeStatsPublisher(appRuntime);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const heartbeatData = new HeartbeatDataPlane(store, appRuntime);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const settings = new Settings(appRuntime);
const phases = Promise.withResolvers();
runApp(appRuntime, phases.promise);
const { config, dataPaths, tls, recordError, io } = await appRuntime
    .runPromise(
        Effect.all({
            config: AppConfig,
            dataPaths: DataDirectory.useSync(({ paths }) => paths),
            tls: ListenerTls.useSync(({ options }) => options),
            recordError: makeRecordError,
            io: Realtime.useSync(({ adapter }) => adapter),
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
const server = new IgloMonitorServer(
    store,
    settings,
    config,
    dataPaths,
    recordError,
    appRuntime,
    io,
    makeCertificateObserver(appRuntime)
);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const databaseMaintenance = new DatabaseMaintenanceCoordinator(appRuntime);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const monitors = new MonitorLifecycleClient(appRuntime);
const versionChecker = createVersionChecker(settings, config.pretendUpdateExists);
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
const backgroundJobs = new BackgroundJobs(
    () => server.getTimezone(),
    (timezone) => scheduleBackgroundJobs(store, databaseMaintenance, timezone, appRuntime)
);
server.backgroundJobs = backgroundJobs;
const runHeartbeatWrite = (signal, operation) => databaseMaintenance.runUnlessAborted(signal, operation);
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
    io.initialize = async (socket) => {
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
            stats,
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
            monitors
        );
        tagSocketHandler(socket, appRuntime, server);
        settingsSocketHandler(
            socket,
            appRuntime,
            server,
            io,
            settings,
            versionChecker,
            server.notificationProviderRegistry
        );
        clearSocketHandler(socket, appRuntime, heartbeatData, io, monitors);

        cloudflared.socketHandler(socket, appRuntime);
        databaseSocketHandler(socket, appRuntime);
        proxySocketHandler(socket, appRuntime, io, server, monitors);
        dockerSocketHandler(socket, appRuntime, io, dataPaths.dockerTlsDir);
        maintenanceSocketHandler(socket, appRuntime, server);
        apiKeySocketHandler(socket, appRuntime, io);
        remoteBrowserSocketHandler(socket, appRuntime, io, server);
        generalSocketHandler(socket, appRuntime, server, settings, versionChecker);
        chartSocketHandler(socket, appRuntime);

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
    };

    log.debug("server", "Init the server");

    await server.start();

    listenWithBunServe({
        server,
        store: store,
        databaseMaintenance,
        heartbeatData,
        alerts,
        stats,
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
    await monitors.startAll();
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

/** The steps of the shutdown. The database is closed afterwards, with the other services. */
const stopSteps = [
    async () => {
        log.info("server", "Shutdown requested");
    },
    // First, because it limits how long the others wait for notifications.
    () => appRuntime.runPromise(Notifications.use(({ endAtStop }) => endAtStop)),
    () => monitors.beginShutdown(),
    () => server.stop(),
    async () => {
        log.info("server", "Stopping all monitors");
        await monitors.stopAll();
    },
    async () => {
        await server.getLoadedMonitorType("real-browser")?.resetChrome();
    },
    () => sleep(2000),
    async () => backgroundJobs.stop(),
    async () => versionChecker.stop(),
    async () => {
        // Maintenance needs the services to recover, and a reply may go through the tunnel.
        const complete = await appRuntime.runPromise(
            finishReplies(server.bunHttpServer, async () => {
                await databaseMaintenance.finish();
                io.disconnectAll();
            })
        );
        if (!complete) {
            log.warn("server", "Some clients did not finish their request or read their reply in time");
        }
    },
    async () => {
        void server.bunHttpServer?.stop(true);
    },
    () => cloudflared.stop(),
];

// Catch unexpected errors here
// oxlint-disable-next-line iglo/no-global-state -- Legacy composition root, until #118 sweeps what the rewrites leave.
let unexpectedErrorHandler = (error, promise) => {
    writeAlways("server", "error", error);
    recordError(error);
    writeAlways(
        "server",
        "error",
        "If you keep encountering errors, please report to https://github.com/iglo-tech/iglo.monitor/issues"
    );
};
process.addListener("unhandledRejection", unexpectedErrorHandler);
process.addListener("uncaughtException", unexpectedErrorHandler);

phases.resolve({
    start: startServer,
    afterStart: startBackgroundWork,
    stop: stopSteps,
    reportError: unexpectedErrorHandler,
});
