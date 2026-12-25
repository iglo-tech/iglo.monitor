import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { version } from "@/package-meta";
import { belongsToOtherAccount } from "@/server/account-ownership";
import { alertDetails } from "@/server/alert-details";
import type { AlertHeartbeat, AlertMonitor, AlertServer } from "@/server/alert-details";
import type { CertificateObserver } from "@/server/certificate-observer";
import { CheckError, checkError, describeConnectionError, hostOf, secretsOfMonitor } from "@/server/connection-error";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { DockerHost } from "@/server/docker";
import type DomainExpiry from "@/server/domain-expiry";
import httpClient, { HttpClientError } from "@/server/http-client";
import { parseJsonSetting } from "@/server/json-setting";
import { log } from "@/server/logger";
import Monitor from "@/server/model/monitor";
import type { checkHttpMonitor } from "@/server/monitor-http";
import type { CheckFindings } from "@/server/monitor-record";
import { findSettingsError } from "@/server/monitor-json-settings";
import type { CheckFailed, PreparedCheck } from "@/server/monitor-types/check";
import { fromLegacy } from "@/server/monitor-types/from-legacy";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import type { AppConfigValues } from "@/server/services/app-config";
import { areGroupsActive } from "@/server/services/active-groups";
import type { DataPaths } from "@/server/services/data-directory";
import { errorMessage } from "@/server/services/error-message";
import { Heartbeats } from "@/server/services/heartbeats";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import { MonitorResults } from "@/server/services/monitor-results";
import type { BeatModel } from "@/server/services/monitor-results";
import { MonitorRunError } from "@/server/services/monitor-runner";
import type { MonitorModel } from "@/server/services/monitor-runner";
import { PUSH_RESEND_TOLERANCE_MS } from "@/server/services/pushes";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";
import { parseTime } from "@/server/stored-time";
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
export interface CheckedMonitor extends Omit<HttpMonitor, "id">, Pick<AlertMonitor, "columns"> {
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

type Heartbeat = BeatModel & AlertHeartbeat;

/** What the next check needs from the last result. */
interface PreviousBeat {
    readonly status: unknown;
    readonly time: unknown;
}

/** The checks of a monitor from one start to its stop. */
export interface CheckRun {
    previousBeat: PreviousBeat | undefined;
    retries: number;
    /** Nothing is stored or announced any more. */
    readonly isStopped: () => boolean;
    /** A group above it is paused, so it waits without checking. */
    fallAsleep(): void;
    /** Whether it was asleep until now. */
    wakeUp(): boolean;
}

/** A type that is not rewritten yet. */
interface LegacyType {
    readonly allowCustomStatus: boolean;
    /** The signal aborts when the monitor is stopped. */
    check(
        monitor: CheckedMonitor,
        model: Heartbeat,
        server: CheckServer,
        heartbeats: { readonly store: CheckStore },
        signal: AbortSignal
    ): Promise<void>;
}

interface CheckServer extends DomainServer, AlertServer {
    readonly certificates: CertificateObserver;
    readonly config: Pick<AppConfigValues, "demoMode" | "logResponseBodyMonitorID">;
    readonly dataPaths: Pick<DataPaths, "dockerTlsDir">;
    readonly monitorTypeList: Record<string, { readonly supportsConditions: boolean } | undefined>;
    getMonitorType(type: string): Promise<LegacyType | { readonly run: PreparedCheck } | null | undefined>;
    sendMaintenanceListByUserID(userID: number): Promise<void>;
}

interface CheckStore extends Pick<SQLiteStore, "getAll" | "getCell" | "getRow" | "isoDateTimeMillis"> {
    createModel(table: "heartbeat"): Heartbeat;
}

/** The parts of the server that are not services yet. */
export interface CheckContext {
    readonly server: CheckServer;
    readonly store: CheckStore;
}

function newHeartbeat(store: CheckStore, monitor: CheckedMonitor) {
    const model = store.createModel("heartbeat");
    model.monitor_id = monitor.id;
    model.time = store.isoDateTimeMillis(dayjs.utc());
    model.status = monitor.isUpsideDown() ? flipStatus(DOWN) : DOWN;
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

async function checkDocker(monitor: CheckedMonitor, model: Heartbeat, { server, store }: CheckContext) {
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

/** Runs a registry type and puts what it found into the beat. Throws if it failed. */
async function runType(
    type: LegacyType | { readonly run: PreparedCheck },
    monitor: CheckedMonitor,
    model: Heartbeat,
    signal: AbortSignal,
    { server, store }: CheckContext
) {
    let check: Effect.Effect<CheckFindings, CheckFailed>;
    if ("run" in type) {
        check = type.run(monitor);
    } else {
        // An old class writes into a beat of its own, which starts as this one did.
        const beat = newHeartbeat(store, monitor);
        check = fromLegacy(type, beat, [monitor, beat, server, { store }, signal]);
    }
    // An old class gets the signal itself, and the stop waits for the one that ends itself on it.
    const outcome = await server.runtime.runPromise(Effect.result(check), "run" in type ? { signal } : {});
    if (Result.isFailure(outcome)) {
        Object.assign(model, outcome.failure.findings);
        throw outcome.failure.cause;
    }
    Object.assign(model, outcome.success);
}

/** Asks the target. Throws if it is down. */
async function checkTarget(monitor: CheckedMonitor, model: Heartbeat, signal: AbortSignal, context: CheckContext) {
    const { server, store } = context;
    if (monitor.type === "http" || monitor.type === "keyword" || monitor.type === "json-query") {
        const { checkHttpMonitor } = await import("@/server/monitor-http");
        await checkHttpMonitor(monitor, model, store, server, signal);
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
        // A stop during the load must not start the check: a type only listens for a later one.
        signal.throwIfAborted();
        await runType(monitorType, monitor, model, signal, context);

        model.ping ??= dayjs().valueOf() - startTime;
    } else if (monitor.type === "kafka-producer") {
        await checkKafkaProducer(monitor, model);
    } else {
        throw new CheckError("Unknown Monitor Type");
    }
}

/** These end their own requests when the monitor is stopped, and then what they still write. */
const endsItself = new Set(["http", "keyword", "json-query", "real-browser"]);

/**
 * `checkTarget`, but a stop of the monitor does not wait for a check that cannot be ended. That one goes on unheard until
 * a limit of its own ends it, and closes what it has opened then.
 */
function checkUntilStopped(
    monitor: CheckedMonitor,
    model: Heartbeat,
    signal: AbortSignal,
    context: CheckContext
): Promise<void> {
    const check = checkTarget(monitor, model, signal, context);
    return endsItself.has(monitor.type) ? check : unlessStopped(check, signal);
}

/** `work`, but a stop of the monitor does not wait for it. It goes on unheard. */
function unlessStopped<A>(work: Promise<A>, signal: AbortSignal): Promise<A> {
    const stopped = Promise.withResolvers<never>();
    const stop = () => stopped.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) {
        stop();
    }
    return Promise.race([work, stopped.promise]).finally(() => signal.removeEventListener("abort", stop));
}

/** Fails if the last push is too old. Returns the milliseconds until the next look if it is not. */
function checkPush(
    monitor: CheckedMonitor,
    model: Heartbeat,
    previousBeat: PreviousBeat | undefined,
    interval: number
) {
    log.debug("monitor", `[${monitor.name}] Checking monitor at ${dayjs().format("YYYY-MM-DD HH:mm:ss.SSS")}`);
    if (!previousBeat) {
        model.duration = interval;
        throw new CheckError("No heartbeat in the time window");
    }
    const msSinceLastBeat = dayjs.utc().valueOf() - parseTime(previousBeat.time);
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

/** What an expiry alert of the domain needs. */
async function lookUpDomainExpiry(monitor: CheckedMonitor, { server, store }: CheckContext) {
    const { default: DomainExpiry } = await import("@/server/domain-expiry");
    const { domain } = await DomainExpiry.checkSupport(monitor, server.settings);
    const expiryDate = domain && (await DomainExpiry.checkExpiry(domain, server));
    if (!(domain && expiryDate && (await Monitor.isParentActive(monitor.id, store)))) {
        log.debug("monitor", `Failed getting expiration date for domain ${domain}`);
        return null;
    }
    const notifications = await server.runtime.runPromise(
        NotificationLinkRepository.use((links) => links.list(monitor.id))
    );
    return { DomainExpiry, domain, notifications };
}

/** An alert that cannot be sent does not fail the check. */
async function checkDomainExpiry(monitor: CheckedMonitor, signal: AbortSignal, context: CheckContext) {
    try {
        // The lookup is shared with other monitors, so a stop only leaves it behind.
        const found = await unlessStopped(lookUpDomainExpiry(monitor, context), signal);
        if (found && !signal.aborted) {
            const { DomainExpiry, domain, notifications } = found;
            DomainExpiry.sendNotifications(context.server, domain, notifications, monitor.id).catch(
                (error: unknown) => {
                    log.error("domain_expiry", `Cannot send the domain alerts of ${monitor.name}:`, error);
                }
            );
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

/**
 * Asks the target and puts the answer into the heartbeat. Returns the milliseconds until the next look if there is
 * nothing to store.
 */
async function runCheck(
    monitor: CheckedMonitor,
    run: CheckRun,
    model: Heartbeat,
    interval: number,
    signal: AbortSignal,
    context: CheckContext
) {
    const { server, store } = context;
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
            // A monitor that is deleted or paused while the check begins asks its target nothing more.
            if (run.isStopped()) {
                return null;
            }
            await checkUntilStopped(monitor, model, signal, context);
        }

        if (monitor.isUpsideDown()) {
            model.status = flipStatus(model.status);

            if (model.status === DOWN) {
                throw new CheckError("Flip UP to DOWN");
            }
        }

        run.retries = 0;
    } catch (error) {
        // A check that the stop has ended says nothing about the target.
        if (run.isStopped()) {
            return null;
        }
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

    if (!run.isStopped() && model.status !== MAINTENANCE && Boolean(monitor.domainExpiryNotification)) {
        await checkDomainExpiry(monitor, signal, context);
    }
    return null;
}

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) => new MonitorRunError({ message: errorMessage(cause), cause }),
    });

/** The runner knows only the parts of the model that it needs itself. */
const isChecked = (monitor: MonitorModel): monitor is CheckedMonitor & MonitorModel => "isUpsideDown" in monitor;

const toRunError = (error: Error) =>
    error instanceof MonitorRunError ? error : new MonitorRunError({ message: error.message, cause: error });

/** Decides again whether a push is missing, because one may have come while the check waited to be stored. */
const recheckPush = Effect.fnUntraced(function* (
    beats: BeatsInTurn,
    monitor: CheckedMonitor,
    run: CheckRun,
    interval: number,
    { server, store }: CheckContext
) {
    const latest = yield* beats.latest;
    run.previousBeat = latest;
    run.retries = Number(latest?.retries ?? 0);
    const model = newHeartbeat(store, monitor);

    if (yield* attempt(() => Monitor.isUnderMaintenance(store, monitor.id, server))) {
        model.msg = "Monitor under maintenance";
        model.status = MAINTENANCE;
        run.retries = 0;
    } else {
        if (latest) {
            const msSinceLastBeat = dayjs.utc().valueOf() - parseTime(latest.time);
            if (
                latest.status === (monitor.isUpsideDown() ? DOWN : UP) &&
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
});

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

/** The checks of the monitors: one asks the target, stores the result and tells the owner about it. */
export const makeMonitorChecks = (contextOf: () => CheckContext) =>
    Effect.gen(function* () {
        const sqlite = yield* Sqlite;
        const heartbeats = yield* Heartbeats;
        const results = yield* MonitorResults;
        const gate = yield* DatabaseMaintenance;

        const check = Effect.fnUntraced(function* (monitor: CheckedMonitor, run: CheckRun, signal: AbortSignal) {
            const context = contextOf();
            const { server, store } = context;
            // Below a paused group a monitor checks nothing. It only looks again after its interval, so it cannot stay
            // asleep if nobody wakes it.
            const asleepDelay = monitor.interval * 1000;
            const fallsAsleep = Effect.map(areGroupsActive(sqlite, monitor.id), (isActive) => {
                if (!isActive && !run.isStopped()) {
                    run.fallAsleep();
                }
                return !isActive;
            });

            if (run.isStopped()) {
                return null;
            }
            if (yield* fallsAsleep) {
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
                const latest = yield* heartbeats.latest(monitor.id);
                run.previousBeat = latest;
                if (latest) {
                    run.retries = Number(latest.retries);
                }
            }

            let model = newHeartbeat(store, monitor);
            const nextLook = yield* attempt(() => runCheck(monitor, run, model, interval, signal, context));
            if (nextLook !== null) {
                return nextLook;
            }
            if (run.isStopped()) {
                return null;
            }

            const storeResult = Effect.fnUntraced(function* (beats: BeatsInTurn) {
                if (run.isStopped()) {
                    return null;
                }
                if (monitor.type === "push") {
                    const missing = yield* recheckPush(beats, monitor, run, interval, context);
                    if (typeof missing === "number") {
                        return missing;
                    }
                    model = missing;
                }
                if (model.status === PENDING && monitor.retryInterval > 0) {
                    interval = monitor.retryInterval;
                }

                const isDone = yield* results.store(
                    beats,
                    {
                        monitor,
                        model,
                        previous: run.previousBeat,
                        tolerance: monitor.type === "push" ? PUSH_RESEND_TOLERANCE_MS : RESEND_SCHEDULER_TOLERANCE_MS,
                        details: alertDetails(server, monitor, model),
                    },
                    {
                        mayStore: Effect.suspend(() => {
                            logResult(monitor, model, run.retries, interval);
                            return Effect.map(fallsAsleep, (isAsleep) => !isAsleep && !run.isStopped());
                        }),
                        isStopped: run.isStopped,
                    }
                );
                if (!isDone) {
                    return run.isStopped() ? null : asleepDelay;
                }
                if (model.important) {
                    yield* attempt(() => server.sendMaintenanceListByUserID(monitor.user_id));
                }
                yield* results.publish(monitor, model);

                run.previousBeat = { status: model.status, time: model.time };
                if (run.isStopped()) {
                    log.info("monitor", `[${monitor.name}] isStop = true, no next check.`);
                    return null;
                }
                const delay = Math.max(1, interval * 1000 - dayjs().diff(dayjs.utc(model.time)));
                log.debug("monitor", `[${monitor.name}] Next heartbeat in: ${delay}ms`);
                return delay;
            });
            // A stop ends the wait for a cleanup of the database, but nothing that has started.
            return yield* Effect.interruptible(
                gate.run(Effect.uninterruptible(heartbeats.exclusively(monitor.id, storeResult)))
            );
        });

        return {
            areGroupsActive: (monitorID: number) => Effect.mapError(areGroupsActive(sqlite, monitorID), toRunError),
            /** Returns the milliseconds until the next check, or null if the monitor was stopped meanwhile. */
            check: (monitor: MonitorModel, run: CheckRun, signal: AbortSignal) =>
                isChecked(monitor)
                    ? Effect.mapError(check(monitor, run, signal), toRunError)
                    : Effect.die(new TypeError("This monitor was not loaded from the database")),
        };
    });
