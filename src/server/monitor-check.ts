import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { version } from "@/package-meta";
import { belongsToOtherAccount } from "@/server/account-ownership";
import type { AlertHeartbeat, AlertMonitor, AlertSender, AlertServer } from "@/server/alert-sender";
import { CheckError, checkError, describeConnectionError, hostOf, secretsOfMonitor } from "@/server/connection-error";
import { DockerHost } from "@/server/docker";
import type DomainExpiry from "@/server/domain-expiry";
import httpClient, { HttpClientError } from "@/server/http-client";
import { parseJsonSetting } from "@/server/json-setting";
import { log } from "@/server/logger";
import Monitor, { PUSH_RESEND_TOLERANCE_MS } from "@/server/model/monitor";
import type { checkHttpMonitor } from "@/server/monitor-http";
import { findSettingsError } from "@/server/monitor-json-settings";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import type { CertificateObserver } from "@/server/certificate-observer";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import type { AppConfigValues } from "@/server/services/app-config";
import type { DataPaths } from "@/server/services/data-directory";
import type { SQLiteStore } from "@/server/sqlite-store";
import type { StatsPublisher } from "@/server/stats-publisher";
import TranslatableError from "@/server/translatable-error";
import { dockerURL } from "@/util/docker-url";
import { flipStatus } from "@/util/status";

// Timer and wall-clock rounding can put a scheduled heartbeat just before its deadline.
const RESEND_SCHEDULER_TOLERANCE_MS = 100;
/** Clocks differ, so a push may come this much later than its interval. */
const PUSH_BUFFER_MS = 1000;

dayjs.extend(utc);

type HttpMonitor = Parameters<typeof checkHttpMonitor>[0];
type DomainServer = Parameters<typeof DomainExpiry.checkExpiry>[1];

/** What a check reads from a monitor. `normalizeRuntimeConfig` has put its numbers in range. */
export interface CheckedMonitor extends Omit<HttpMonitor, "id">, Pick<AlertMonitor, "toJSON"> {
    readonly id: number;
    interval: number;
    retryInterval: number;
    maxretries: number;
    subtype?: unknown;
    hostname: string;
    port?: number | null;
    grpcUrl?: unknown;
    databaseConnectionString?: unknown;
    ping_count?: number;
    ping_numeric?: boolean;
    ping_per_request_timeout?: number;
    packetSize?: number;
    docker_container?: unknown;
    docker_host?: unknown;
    radiusUsername?: string | null;
    radiusPassword?: string | null;
    radiusCalledStationId?: string | null;
    radiusCallingStationId?: string | null;
    radiusSecret: string;
    kafkaProducerBrokers: string;
    kafkaProducerTopic?: unknown;
    kafkaProducerMessage?: unknown;
    kafkaProducerAllowAutoTopicCreation?: unknown;
    kafkaProducerSsl?: unknown;
    kafkaProducerSaslOptions: string;
    domainExpiryNotification?: unknown;
    retry_only_on_status_code_failure?: unknown;
    isUpsideDown(): boolean;
}

export interface Heartbeat extends Pick<AlertHeartbeat, "toJSONAsync"> {
    monitor_id: number;
    time: string;
    status: number;
    msg?: string;
    ping?: number;
    duration?: number;
    downCount: number;
    retries: number;
    important: boolean;
    toJSON(): object;
}

/** The checks of a monitor from one start to its stop. */
export interface CheckRun {
    previousBeat: Heartbeat | null;
    retries: number;
    /** Nothing is stored or announced any more. */
    isStopped(): boolean;
    /** A group above it is paused, so it waits without checking. */
    fallAsleep(): void;
    /** Whether it was asleep until now. */
    wakeUp(): boolean;
}

interface MonitorType {
    readonly allowCustomStatus: boolean;
    /** The signal aborts when the monitor is stopped. */
    check(
        monitor: CheckedMonitor,
        model: Heartbeat,
        server: CheckServer,
        heartbeatData: CheckHeartbeats,
        signal: AbortSignal
    ): Promise<void>;
}

interface CheckServer extends DomainServer, AlertServer {
    readonly certificates: CertificateObserver;
    readonly config: Pick<AppConfigValues, "demoMode" | "logResponseBodyMonitorID">;
    readonly dataPaths: Pick<DataPaths, "dockerTlsDir">;
    readonly monitorTypeList: Record<string, { readonly supportsConditions: boolean } | undefined>;
    getMonitorType(type: string): Promise<MonitorType | null | undefined>;
    sendMaintenanceListByUserID(userID: number): Promise<void>;
}

interface CheckHeartbeats {
    readonly store: Pick<SQLiteStore, "getAll" | "getCell" | "getRow" | "isoDateTimeMillis"> & {
        createModel(table: "heartbeat"): Heartbeat;
    };
    latest(monitorID: number): Promise<Heartbeat | null>;
    runOperation<T>(monitorID: number, operation: () => Promise<T>): Promise<T>;
    commitWrite(model: Heartbeat): Promise<void>;
}

/** The parts of the server that are not services yet. */
export interface CheckContext {
    readonly io: { to(userID: number): { emit(event: string, payload: unknown): void } };
    readonly server: CheckServer;
    readonly heartbeatData: CheckHeartbeats;
    readonly alerts: AlertSender;
    readonly stats: StatsPublisher;
    /** Waits for a cleanup of the database, unless the signal aborts. Then it returns null. */
    readonly runHeartbeatWrite: <T>(signal: AbortSignal, operation: () => Promise<T>) => Promise<T | null>;
}

function newHeartbeat({ store }: CheckHeartbeats, monitor: CheckedMonitor, previousBeat: Heartbeat | null) {
    const model = store.createModel("heartbeat");
    model.monitor_id = monitor.id;
    model.time = store.isoDateTimeMillis(dayjs.utc());
    model.status = monitor.isUpsideDown() ? flipStatus(DOWN) : DOWN;
    model.downCount = previousBeat?.downCount || 0;
    return model;
}

/** Counts a failed check. It stays pending while it has retries left. */
function countFailure(monitor: CheckedMonitor, run: CheckRun, model: Heartbeat) {
    if (monitor.maxretries > 0 && run.retries < monitor.maxretries) {
        model.status = PENDING;
    }
    // Continue counting retries during DOWN
    run.retries++;
}

interface ContainerState {
    readonly Running?: unknown;
    readonly Paused?: unknown;
    readonly Restarting?: unknown;
    readonly Status?: unknown;
    readonly Health?: { readonly Status: string } | null;
}

const hasState = (data: unknown): data is { State: ContainerState } =>
    typeof data === "object" && data !== null && "State" in data && Boolean(data.State);

async function checkDocker(monitor: CheckedMonitor, model: Heartbeat, { heartbeatData, server }: CheckContext) {
    const { store } = heartbeatData;
    log.debug("monitor", `[${monitor.name}] Prepare Options for Axios`);

    // Docker reports container names with a leading slash.
    const container = String(monitor.docker_container ?? "").replace(/^\//, "");

    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
        throw new CheckError("Invalid Docker container name or ID");
    }

    const options: Parameters<typeof httpClient.request>[0] = {
        url: `/containers/${encodeURIComponent(container)}/json`,
        timeout: monitor.timeout * 1000,
        headers: {
            Accept: "*/*",
        },
    };

    if (await belongsToOtherAccount(store, "docker_host", monitor.docker_host, monitor.user_id)) {
        throw new CheckError("Failed to load docker host config");
    }

    const dockerHost = await store.getRow("SELECT docker_type, docker_daemon FROM docker_host WHERE id = ?", [
        monitor.docker_host,
    ]);

    if (!dockerHost) {
        throw new CheckError("Failed to load docker host config");
    }

    if (dockerHost.docker_type === "socket") {
        options.socketPath = String(dockerHost.docker_daemon);
        options.url = "http://localhost" + options.url;
    } else if (dockerHost.docker_type === "tcp") {
        options.baseURL = dockerURL(String(dockerHost.docker_daemon));
        options.tls = {
            ...(await DockerHost.getHttpsAgentOptions(
                dockerHost.docker_type,
                options.baseURL,
                server.dataPaths.dockerTlsDir
            )),
            rejectUnauthorized: !monitor.getIgnoreTls(),
        };
        // Bun fetch cannot enable SSL_OP_LEGACY_SERVER_CONNECT for older Docker daemons.
        log.debug(
            "monitor",
            `[${monitor.name}] Docker-over-TCP uses Bun fetch TLS; legacy TLS renegotiation is not supported`
        );
    }

    log.debug("monitor", `[${monitor.name}] HTTP Request`);
    const { data } = await httpClient.request(options);

    if (!hasState(data)) {
        throw new CheckError("Container state is not available");
    }
    const { State: state } = data;
    if (!state.Running) {
        throw checkError`Container State is ${state.Status}`;
    }
    if (state.Paused) {
        throw new CheckError("Container is in a paused state");
    }
    if (state.Restarting) {
        model.status = PENDING;
        model.msg = "Container is reporting it is currently restarting";
    } else if (state.Health && state.Health.Status !== "none") {
        // if healthchecks are disabled (?), Health MAY not be present
        if (state.Health.Status === "healthy") {
            model.status = UP;
            model.msg = "healthy";
        } else if (state.Health.Status === "unhealthy") {
            throw new CheckError("Container State is unhealthy according to its healthcheck");
        } else {
            model.status = PENDING;
            model.msg = state.Health.Status;
        }
    } else {
        model.status = UP;
        model.msg = `Container has not reported health and is currently ${String(state.Status)}. As it is running, it is considered UP. Consider adding a health check for better service visibility`;
    }
}

async function checkRadius(monitor: CheckedMonitor, model: Heartbeat) {
    const startTime = dayjs().valueOf();
    const { radius } = await import("@/server/radius");
    const resp = await radius(
        monitor.hostname,
        monitor.radiusUsername,
        monitor.radiusPassword,
        monitor.radiusCalledStationId,
        monitor.radiusCallingStationId,
        monitor.radiusSecret,
        // Monitors that were created before the update have no port.
        monitor.port ?? 1812,
        monitor.timeout * 1000 * 0.5
    );

    model.msg = resp.code;
    model.status = UP;
    model.ping = dayjs().valueOf() - startTime;
}

async function checkKafkaProducer(monitor: CheckedMonitor, model: Heartbeat) {
    const startTime = dayjs().valueOf();
    const { kafkaProducerAsync } = await import("@/server/kafka");
    model.msg = await kafkaProducerAsync(
        parseJsonSetting(monitor.kafkaProducerBrokers),
        monitor.kafkaProducerTopic,
        monitor.kafkaProducerMessage,
        {
            allowAutoTopicCreation: monitor.kafkaProducerAllowAutoTopicCreation,
            ssl: monitor.kafkaProducerSsl,
            clientId: `iglo.monitor/${version}`,
            interval: monitor.interval,
            timeout: monitor.timeout,
            connectionTimeout: monitor.timeout,
        },
        parseJsonSetting(monitor.kafkaProducerSaslOptions)
    );
    model.status = UP;
    model.ping = dayjs().valueOf() - startTime;
}

/** Asks the target. Throws if it is down. */
async function checkTarget(monitor: CheckedMonitor, model: Heartbeat, signal: AbortSignal, context: CheckContext) {
    const { heartbeatData, server } = context;
    if (monitor.type === "http" || monitor.type === "keyword" || monitor.type === "json-query") {
        const { checkHttpMonitor } = await import("@/server/monitor-http");
        await checkHttpMonitor(monitor, model, heartbeatData.store, server);
    } else if (monitor.type === "ping") {
        const { ping } = await import("@/server/ping");
        model.ping = await ping(
            monitor.hostname,
            monitor.ping_count,
            "",
            monitor.ping_numeric,
            monitor.packetSize,
            monitor.timeout,
            monitor.ping_per_request_timeout
        );
        model.msg = "";
        model.status = UP;
    } else if (monitor.type === "docker") {
        await checkDocker(monitor, model, context);
    } else if (monitor.type === "radius") {
        await checkRadius(monitor, model);
    } else if (monitor.type in server.monitorTypeList) {
        const startTime = dayjs().valueOf();
        const monitorType = await server.getMonitorType(monitor.type);
        if (!monitorType) {
            throw new CheckError("Unknown Monitor Type");
        }
        await monitorType.check(monitor, model, server, heartbeatData, signal);

        if (!monitorType.allowCustomStatus && model.status !== UP) {
            throw new CheckError(
                "The monitor implementation is incorrect, non-UP error must throw error inside check()"
            );
        }

        model.ping ??= dayjs().valueOf() - startTime;
    } else if (monitor.type === "kafka-producer") {
        await checkKafkaProducer(monitor, model);
    } else {
        throw new CheckError("Unknown Monitor Type");
    }
}

/** Fails if the last push is too old. Returns the milliseconds until the next look if it is not. */
function checkPush(monitor: CheckedMonitor, model: Heartbeat, previousBeat: Heartbeat | null, interval: number) {
    log.debug("monitor", `[${monitor.name}] Checking monitor at ${dayjs().format("YYYY-MM-DD HH:mm:ss.SSS")}`);
    if (!previousBeat) {
        model.duration = interval;
        throw new CheckError("No heartbeat in the time window");
    }
    const msSinceLastBeat = dayjs.utc().valueOf() - dayjs.utc(previousBeat.time).valueOf();
    log.debug("monitor", `[${monitor.name}] msSinceLastBeat = ${msSinceLastBeat}`);

    // If the previous beat was down or pending we use the regular interval or retry interval.
    if (
        previousBeat.status !== (monitor.isUpsideDown() ? DOWN : UP) ||
        msSinceLastBeat > interval * 1000 + PUSH_BUFFER_MS
    ) {
        model.duration = Math.round(msSinceLastBeat / 1000);
        throw new CheckError("No heartbeat in the time window");
    }
    const timeout = Math.max(PUSH_BUFFER_MS, interval * 1000 - msSinceLastBeat + PUSH_BUFFER_MS);
    log.debug("monitor", `[${monitor.name}] timeout = ${timeout}`);
    return timeout;
}

const responseDataOf = (error: unknown) => (error instanceof HttpClientError ? error.response?.data : undefined);

const isTimeout = (error: unknown) => error instanceof Error && error.name === "CanceledError";

/** Puts a failed check into the heartbeat. */
async function describeFailure(monitor: CheckedMonitor, model: Heartbeat, error: unknown) {
    model.msg = isTimeout(error)
        ? `timeout by AbortSignal (${monitor.timeout}s)`
        : describeConnectionError(
              error,
              secretsOfMonitor(monitor),
              hostOf(monitor.databaseConnectionString || monitor.url)
          );

    const data = responseDataOf(error);
    if (monitor.getSaveErrorResponse() && data !== undefined) {
        await monitor.saveResponseData(model, data);
    }
}

/** An alert that cannot be sent does not fail the check. */
async function checkDomainExpiry(monitor: CheckedMonitor, { heartbeatData, server }: CheckContext) {
    const { store } = heartbeatData;
    try {
        const { default: DomainExpiry } = await import("@/server/domain-expiry");
        const { domain } = await DomainExpiry.checkSupport(monitor, server.settings);
        const expiryDate = domain && (await DomainExpiry.checkExpiry(domain, server));
        if (domain && expiryDate && (await Monitor.isParentActive(monitor.id, store))) {
            DomainExpiry.sendNotifications(
                server,
                domain,
                await server.runtime.runPromise(NotificationLinkRepository.use((links) => links.list(monitor.id))),
                monitor.id
            ).catch((error: unknown) => {
                log.error("domain_expiry", `Cannot send the domain alerts of ${monitor.name}:`, error);
            });
        } else {
            log.debug("monitor", `Failed getting expiration date for domain ${domain}`);
        }
    } catch (error) {
        if (
            error instanceof TranslatableError &&
            error.message === "domain_expiry_unsupported_unsupported_tld_no_rdap_endpoint"
        ) {
            log.warn(
                "domain_expiry",
                `Domain expiry unsupported for '.${error.meta.publicSuffix}' because its RDAP endpoint is not listed in the IANA database.`
            );
        }
    }
}

/** Decides again whether a push is missing, because one may have come while the check waited to be stored. */
async function recheckPush(monitor: CheckedMonitor, run: CheckRun, interval: number, context: CheckContext) {
    const { heartbeatData, server } = context;
    run.previousBeat = await heartbeatData.latest(monitor.id);
    run.retries = run.previousBeat?.retries || 0;
    const model = newHeartbeat(heartbeatData, monitor, run.previousBeat);

    if (await Monitor.isUnderMaintenance(heartbeatData.store, monitor.id, server)) {
        model.msg = "Monitor under maintenance";
        model.status = MAINTENANCE;
        run.retries = 0;
    } else {
        if (run.previousBeat) {
            const msSinceLastBeat = dayjs.utc().valueOf() - dayjs.utc(run.previousBeat.time).valueOf();
            if (
                run.previousBeat.status === (monitor.isUpsideDown() ? DOWN : UP) &&
                msSinceLastBeat <= interval * 1000 + PUSH_BUFFER_MS
            ) {
                run.retries = 0;
                return Math.max(PUSH_BUFFER_MS, interval * 1000 - msSinceLastBeat + PUSH_BUFFER_MS);
            }
            model.duration = Math.round(msSinceLastBeat / 1000);
        } else {
            model.duration = interval;
        }
        model.msg = "No heartbeat in the time window";
        if (monitor.isUpsideDown() && model.status === UP) {
            run.retries = 0;
        } else {
            countFailure(monitor, run, model);
        }
    }
    model.retries = run.retries;
    return model;
}

function logResult(monitor: CheckedMonitor, model: Heartbeat, retries: number, interval: number) {
    const name = `Monitor #${monitor.id} '${monitor.name}'`;
    if (model.status === UP) {
        log.debug(
            "monitor",
            `${name}: Successful Response: ${model.ping} ms | Interval: ${interval} seconds | Type: ${monitor.type}`
        );
    } else if (model.status === PENDING) {
        log.warn(
            "monitor",
            `${name}: Pending: ${model.msg} | Max retries: ${monitor.maxretries} | Retry: ${retries} | Retry Interval: ${interval} seconds | Type: ${monitor.type}`
        );
    } else if (model.status === MAINTENANCE) {
        log.warn("monitor", `${name}: Under Maintenance | Type: ${monitor.type}`);
    } else {
        log.warn("monitor", `${name}: Failing: ${model.msg} | Interval: ${interval} seconds | Type: ${monitor.type}`);
    }
}

/**
 * Checks a monitor once, stores the result and tells the owner about it. Returns the milliseconds until the next check,
 * or null if the monitor was stopped meanwhile.
 */
export async function checkMonitor(
    monitor: CheckedMonitor,
    run: CheckRun,
    signal: AbortSignal,
    context: CheckContext
): Promise<number | null> {
    const { alerts, heartbeatData, io, runHeartbeatWrite, server, stats } = context;
    const { store } = heartbeatData;
    // Below a paused group a monitor checks nothing. It only looks again after its interval, so it cannot stay asleep
    // if nobody wakes it.
    const asleepDelay = monitor.interval * 1000;
    const fallsAsleep = async () => {
        if (await Monitor.isParentActive(monitor.id, store)) {
            return false;
        }
        if (!run.isStopped()) {
            run.fallAsleep();
        }
        return true;
    };

    if (run.isStopped()) {
        return null;
    }
    if (await fallsAsleep()) {
        return asleepDelay;
    }
    if (run.isStopped()) {
        return null;
    }
    if (run.wakeUp() && monitor.type === "push") {
        // Nobody could push during the pause, so the next push gets a full interval.
        return asleepDelay;
    }

    let interval = monitor.interval;
    if (server.config.demoMode && interval < 20) {
        log.info("monitor", "beat interval too low, reset to 20s");
        interval = 20;
    }

    if (!run.previousBeat || monitor.type === "push") {
        run.previousBeat = await heartbeatData.latest(monitor.id);
        if (run.previousBeat) {
            run.retries = run.previousBeat.retries;
        }
    }

    let model = newHeartbeat(heartbeatData, monitor, run.previousBeat);
    const settingsError = findSettingsError(monitor, Boolean(server.monitorTypeList[monitor.type]?.supportsConditions));

    try {
        if (await Monitor.isUnderMaintenance(store, monitor.id, server)) {
            model.msg = "Monitor under maintenance";
            model.status = MAINTENANCE;
        } else if (settingsError) {
            // Also upside down: that nobody checked is no good news.
            model.status = DOWN;
            throw settingsError;
        } else if (monitor.type === "push") {
            const delay = checkPush(monitor, model, run.previousBeat, interval);
            // No need to insert successful heartbeat for push type, so end here
            run.retries = 0;
            return delay;
        } else {
            await checkTarget(monitor, model, signal, context);
        }

        if (monitor.isUpsideDown()) {
            model.status = flipStatus(model.status);

            if (model.status === DOWN) {
                throw new CheckError("Flip UP to DOWN");
            }
        }

        run.retries = 0;
    } catch (error) {
        await describeFailure(monitor, model, error);
        const isJsonQueryError =
            monitor.type === "json-query" &&
            Boolean(monitor.retry_only_on_status_code_failure) &&
            error instanceof Error &&
            error.message.includes("JSON query does not pass");

        if ((monitor.isUpsideDown() && model.status === UP) || isJsonQueryError) {
            // Up although the check failed is upside down mode. A result that the query does not accept is not retried.
            run.retries = 0;
        } else {
            countFailure(monitor, run, model);
        }
    }

    model.retries = run.retries;

    if (run.isStopped()) {
        return null;
    }
    if (model.status !== MAINTENANCE && Boolean(monitor.domainExpiryNotification)) {
        await checkDomainExpiry(monitor, context);
    }
    if (run.isStopped()) {
        return null;
    }

    return runHeartbeatWrite(signal, () =>
        heartbeatData.runOperation(monitor.id, async () => {
            if (run.isStopped()) {
                return null;
            }
            if (monitor.type === "push") {
                const missing = await recheckPush(monitor, run, interval, context);
                if (typeof missing === "number") {
                    return missing;
                }
                model = missing;
            }

            const { previousBeat } = run;
            const isFirstBeat = !previousBeat;
            log.debug("monitor", `[${monitor.name}] Check isImportant`);
            let shouldNotify = false;
            let repeat: ReadonlyArray<LinkedNotification> | undefined;
            model.downCount = 0;
            model.important = Monitor.isImportantBeat(isFirstBeat, previousBeat?.status, model.status);

            if (model.important) {
                if (Monitor.isImportantForNotification(isFirstBeat, previousBeat?.status, model.status)) {
                    shouldNotify = true;
                } else {
                    log.debug(
                        "monitor",
                        `[${monitor.name}] will not sendNotification because it is (or was) under maintenance`
                    );
                }
            } else if (model.status === DOWN) {
                repeat = await alerts.due(
                    monitor.id,
                    model.time,
                    monitor.type === "push" ? PUSH_RESEND_TOLERANCE_MS : RESEND_SCHEDULER_TOLERANCE_MS
                );
                if (repeat.length > 0) {
                    log.debug("monitor", `[${monitor.name}] sendNotification again`);
                    shouldNotify = true;
                }
            }

            if (model.status === PENDING && monitor.retryInterval > 0) {
                interval = monitor.retryInterval;
            }
            logResult(monitor, model, run.retries, interval);

            if (await fallsAsleep()) {
                return asleepDelay;
            }
            if (run.isStopped()) {
                return null;
            }
            await heartbeatData.commitWrite(model);
            if (run.isStopped()) {
                return null;
            }

            if (shouldNotify) {
                log.debug("monitor", `[${monitor.name}] sendNotification`);
                await alerts.send(server, store, { monitor, heartbeat: model, isFirst: isFirstBeat, repeat });
            }

            if (model.important) {
                await server.sendMaintenanceListByUserID(monitor.user_id);
            }

            log.debug("monitor", `[${monitor.name}] Send to socket`);
            io.to(monitor.user_id).emit("heartbeat", model.toJSON());
            await stats.publish(monitor.user_id, monitor.id);

            run.previousBeat = model;
            if (run.isStopped()) {
                log.info("monitor", `[${monitor.name}] isStop = true, no next check.`);
                return null;
            }
            const delay = Math.max(1, interval * 1000 - dayjs().diff(dayjs.utc(model.time)));
            log.debug("monitor", `[${monitor.name}] Next heartbeat in: ${delay}ms`);
            return delay;
        })
    );
}
