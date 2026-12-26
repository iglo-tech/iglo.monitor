import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import { version } from "@/package-meta";
import { belongsToOtherAccount } from "@/server/account-ownership";
import type { CertificateObserver } from "@/server/certificate-observer";
import { CheckError, checkError, describeConnectionError, hostOf, secretsOfMonitor } from "@/server/connection-error";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { DockerHost } from "@/server/docker";
import httpClient, { HttpClientError } from "@/server/http-client";
import { parseJsonSetting } from "@/server/json-setting";
import { log } from "@/server/logger";
import { legacyMonitor } from "@/server/legacy-monitor";
import type { checkHttpMonitor } from "@/server/monitor-http";
import type { CheckFindings, PlainBeat, PlainMonitor, StoredValue } from "@/server/monitor-record";
import { findSettingsError } from "@/server/monitor-json-settings";
import { prepareCheck } from "@/server/monitor-types/check";
import type { CheckFailed, PreparedCheck, TypeMemory } from "@/server/monitor-types/check";
import { fromLegacy } from "@/server/monitor-types/from-legacy";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { AppConfigValues } from "@/server/services/app-config";
import { areGroupsActive } from "@/server/services/active-groups";
import type { DataPaths } from "@/server/services/data-directory";
import { DomainExpiry } from "@/server/services/domain-expiry";
import { errorMessage } from "@/server/services/error-message";
import { Heartbeats } from "@/server/services/heartbeats";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import { Maintenances } from "@/server/services/maintenances";
import { MonitorResults } from "@/server/services/monitor-results";
import { MonitorRunError } from "@/server/services/monitor-runner";
import { PUSH_RESEND_TOLERANCE_MS } from "@/server/services/pushes";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";
import { parseTime, storedTime } from "@/server/stored-time";
import { dockerURL } from "@/util/docker-url";
import { flipStatus } from "@/util/status";

// Timer and wall-clock rounding can put a scheduled heartbeat just before its deadline.
const RESEND_SCHEDULER_TOLERANCE_MS = 100;
/** Clocks differ, so a push may come this much later than its interval. */
const PUSH_BUFFER_MS = 1000;

dayjs.extend(utc);

type HttpMonitor = Parameters<typeof checkHttpMonitor>[0];

/** What the types read from a monitor, until #113 has rewritten all of them. Its numbers are in range. */
export interface CheckedMonitor extends Omit<HttpMonitor, "id"> {
    readonly id: number;
    interval: number;
    retryInterval: number;
    maxretries: number;
    subtype?: unknown;
    mqttCheckType?: StoredValue;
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

/** The beat that a check fills in. */
export interface CheckedBeat extends PlainBeat {
    msg?: string;
}

/** What the next check needs from the last result. */
interface PreviousBeat {
    readonly status: unknown;
    readonly time: unknown;
}

/** What the types have added to a loaded monitor. It outlives a suspension, but not a new load. */
export interface CheckMemory extends TypeMemory {
    /** The monitor as its type last read it. */
    checked?: { readonly from: PlainMonitor; readonly monitor: CheckedMonitor };
}

/** The checks of a monitor from one start to its stop. */
export interface CheckRun {
    previousBeat: PreviousBeat | undefined;
    retries: number;
    /** Nothing is stored or announced any more. */
    readonly isStopped: () => boolean;
    readonly memory: CheckMemory;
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
        model: CheckedBeat,
        server: CheckServer,
        heartbeats: { readonly store: CheckStore },
        signal: AbortSignal
    ): Promise<void>;
}

interface CheckServer {
    readonly certificates: CertificateObserver;
    readonly config: Pick<AppConfigValues, "demoMode" | "logResponseBodyMonitorID">;
    readonly dataPaths: Pick<DataPaths, "dockerTlsDir">;
    readonly monitorTypeList: Record<string, { readonly supportsConditions: boolean } | undefined>;
    readonly runtime: Pick<RepositoryRuntime, "runPromise">;
    getMonitorType(type: string): Promise<LegacyType | { readonly run: PreparedCheck } | null | undefined>;
    sendMaintenanceListByUserID(userID: number): Promise<void>;
}

type CheckStore = Pick<SQLiteStore, "getAll" | "getCell" | "getRow">;

/** The parts of the server that are not services yet. */
export interface CheckContext {
    readonly server: CheckServer;
    readonly store: CheckStore;
}

const newBeat = (monitor: PlainMonitor) =>
    Effect.map(DateTime.now, (now): CheckedBeat => ({
        monitor_id: monitor.id,
        time: storedTime(now),
        status: monitor.upside_down ? flipStatus(DOWN) : DOWN,
        important: false,
    }));

/** Goes on with what the check before has added, also if a proxy was replaced in the settings since. */
function checkedMonitor(monitor: PlainMonitor, { memory }: CheckRun) {
    if (memory.checked?.from !== monitor) {
        const checked = legacyMonitor(monitor);
        if (memory.checked) {
            const { mqttCheckType } = memory.checked.monitor;
            const oauthAccessToken: unknown = memory.checked.monitor.oauthAccessToken;
            Object.assign(checked, { oauthAccessToken, mqttCheckType });
        }
        memory.checked = { from: monitor, monitor: checked };
    }
    return memory.checked.monitor;
}

/** The monitor as an alert shows it. The MQTT type chooses how to check a message once it has got one (#113). */
function alertedMonitor(monitor: PlainMonitor, { memory }: CheckRun): PlainMonitor {
    const used = memory.checked?.monitor.mqttCheckType;
    return used === undefined || used === monitor.mqtt_check_type ? monitor : { ...monitor, mqtt_check_type: used };
}

/** Counts a failed check. It stays pending while it has retries left. */
function countFailure(monitor: PlainMonitor, run: CheckRun, model: CheckedBeat) {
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

async function checkDocker(monitor: CheckedMonitor, model: CheckedBeat, { server, store }: CheckContext) {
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

async function checkRadius(monitor: CheckedMonitor, model: CheckedBeat) {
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

async function checkKafkaProducer(monitor: CheckedMonitor, model: CheckedBeat) {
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
    { monitor, checked, memory }: Target,
    model: CheckedBeat,
    signal: AbortSignal,
    { server, store }: CheckContext
) {
    let check: Effect.Effect<CheckFindings, CheckFailed>;
    if ("run" in type) {
        check = type.run(monitor, memory);
    } else {
        // An old class writes into a beat of its own, which starts as this one did.
        const beat = { ...model };
        check = fromLegacy(type, beat, [checked, beat, server, { store }, signal]);
    }
    // An old class gets the signal itself, and the stop waits for the one that ends itself on it.
    const outcome = await server.runtime.runPromise(Effect.result(check), "run" in type ? { signal } : {});
    if (Result.isFailure(outcome)) {
        Object.assign(model, outcome.failure.findings);
        throw outcome.failure.cause;
    }
    Object.assign(model, outcome.success);
}

/** A monitor, also as the types that are not rewritten read it. */
interface Target {
    readonly monitor: PlainMonitor;
    readonly checked: CheckedMonitor;
    readonly memory: TypeMemory;
}

/** Asks the target. Throws if it is down. */
async function checkTarget(target: Target, model: CheckedBeat, signal: AbortSignal, context: CheckContext) {
    const { checked: monitor } = target;
    const { server, store } = context;
    if (monitor.type === "http" || monitor.type === "keyword" || monitor.type === "json-query") {
        const { checkHttpMonitor } = await import("@/server/monitor-http");
        await checkHttpMonitor(monitor, model, store, server, signal);
    } else if (monitor.type === "ping") {
        const { pingCheck } = await import("@/server/monitor-types/ping");
        // A stop during the load must not start the ping.
        signal.throwIfAborted();
        await runType({ run: prepareCheck(pingCheck) }, target, model, signal, context);
    } else if (monitor.type === "docker") {
        await checkDocker(monitor, model, context);
    } else if (monitor.type === "radius") {
        await checkRadius(monitor, model);
    } else if (monitor.type in server.monitorTypeList) {
        const startTime = dayjs().valueOf();
        const monitorType = await unlessStopped(server.getMonitorType(monitor.type), signal);
        if (!monitorType) {
            throw new CheckError("Unknown Monitor Type");
        }
        // A stop during the load must not start the check: a type only listens for a later one.
        signal.throwIfAborted();
        const check = runType(monitorType, target, model, signal, context);
        // A rewritten type is interrupted, and the stop waits for what it releases then.
        await ("run" in monitorType || endsItself.has(monitor.type) ? check : unlessStopped(check, signal));

        // A type that has no response time says `null`. One that says nothing gets the time of the check.
        if (model.ping === undefined) {
            model.ping = dayjs().valueOf() - startTime;
        }
    } else if (monitor.type === "kafka-producer") {
        await checkKafkaProducer(monitor, model);
    } else {
        throw new CheckError("Unknown Monitor Type");
    }
}

/** These end what they do when the monitor is stopped, and then what they still write. */
const endsItself = new Set(["http", "keyword", "json-query", "ping", "real-browser"]);

/**
 * `checkTarget`, but a stop of the monitor does not wait for a check that cannot be ended. That one goes on unheard until
 * a limit of its own ends it, and closes what it has opened then.
 */
function checkUntilStopped(target: Target, model: CheckedBeat, signal: AbortSignal, context: CheckContext) {
    const { type } = target.monitor;
    const check = checkTarget(target, model, signal, context);
    // `checkTarget` decides for a type of the registry itself.
    return endsItself.has(type) || type in context.server.monitorTypeList ? check : unlessStopped(check, signal);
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
    monitor: PlainMonitor,
    model: CheckedBeat,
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
        previousBeat.status !== (monitor.upside_down ? DOWN : UP) ||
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
async function describeFailure(monitor: CheckedMonitor, model: CheckedBeat, error: unknown, memory: TypeMemory) {
    model.msg = isTimeout(error)
        ? `timeout by AbortSignal (${monitor.timeout}s)`
        : describeConnectionError(
              error,
              secretsOfMonitor(monitor, memory),
              hostOf(monitor.databaseConnectionString || monitor.url)
          );

    const data = responseDataOf(error);
    if (monitor.getSaveErrorResponse() && data !== undefined) {
        await monitor.saveResponseData(model, data);
    }
}

/** Whether a maintenance covers the monitor. A check that cannot find out has failed. */
type Coverage = Result.Result<boolean, { readonly cause: unknown }>;

/**
 * Asks the target and puts the answer into the heartbeat. Returns the milliseconds until the next look if there is
 * nothing to store.
 */
async function runCheck(
    monitor: PlainMonitor,
    run: CheckRun,
    model: CheckedBeat,
    interval: number,
    signal: AbortSignal,
    { context, coverage }: { context: CheckContext; coverage: Coverage }
) {
    const { server } = context;
    const checked = checkedMonitor(monitor, run);
    const settingsError = findSettingsError(monitor, Boolean(server.monitorTypeList[monitor.type]?.supportsConditions));

    try {
        if (Result.isFailure(coverage)) {
            throw coverage.failure.cause;
        }
        if (coverage.success) {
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
            await checkUntilStopped({ monitor, checked, memory: run.memory }, model, signal, context);
        }

        if (monitor.upside_down) {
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
        await describeFailure(checked, model, error, run.memory);
        const isJsonQueryError =
            monitor.type === "json-query" &&
            monitor.retry_only_on_status_code_failure &&
            error instanceof Error &&
            error.message.includes("JSON query does not pass");

        if ((monitor.upside_down && model.status === UP) || isJsonQueryError) {
            // Up although the check failed is upside down mode. A result that the query does not accept is not retried.
            run.retries = 0;
        } else {
            countFailure(monitor, run, model);
        }
    }

    model.retries = run.retries;
    return null;
}

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) => new MonitorRunError({ message: errorMessage(cause), cause }),
    });

const toRunError = (error: Error) =>
    error instanceof MonitorRunError ? error : new MonitorRunError({ message: error.message, cause: error });

/** Decides again whether a push is missing, because one may have come while the check waited to be stored. */
const recheckPush = Effect.fnUntraced(function* (
    beats: BeatsInTurn,
    monitor: PlainMonitor,
    run: CheckRun,
    interval: number,
    maintenances: Pick<Maintenances["Service"], "covers">
) {
    const latest = yield* beats.latest;
    run.previousBeat = latest;
    run.retries = Number(latest?.retries ?? 0);
    const model = yield* newBeat(monitor);

    if (yield* maintenances.covers(monitor.id)) {
        model.msg = "Monitor under maintenance";
        model.status = MAINTENANCE;
        run.retries = 0;
    } else {
        if (latest) {
            const msSinceLastBeat = dayjs.utc().valueOf() - parseTime(latest.time);
            if (
                latest.status === (monitor.upside_down ? DOWN : UP) &&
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
        if (monitor.upside_down && model.status === UP) {
            run.retries = 0;
        } else {
            countFailure(monitor, run, model);
        }
    }
    model.retries = run.retries;
    return model;
});

function logResult(monitor: PlainMonitor, model: CheckedBeat, retries: number, interval: number) {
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

const untilAborted = (signal: AbortSignal) =>
    Effect.callback<void>((resume) => {
        const stop = () => resume(Effect.void);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) {
            stop();
        }
        return Effect.sync(() => signal.removeEventListener("abort", stop));
    });

/** The checks of the monitors: one asks the target, stores the result and tells the owner about it. */
export const makeMonitorChecks = (contextOf: () => CheckContext) =>
    Effect.gen(function* () {
        const sqlite = yield* Sqlite;
        const heartbeats = yield* Heartbeats;
        const results = yield* MonitorResults;
        const gate = yield* DatabaseMaintenance;
        const domains = yield* DomainExpiry;
        const maintenances = yield* Maintenances;

        const check = Effect.fnUntraced(function* (monitor: PlainMonitor, run: CheckRun, signal: AbortSignal) {
            const context = contextOf();
            const { server } = context;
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

            let model = yield* newBeat(monitor);
            const coverage = yield* Effect.result(maintenances.covers(monitor.id));
            const nextLook = yield* attempt(() =>
                runCheck(monitor, run, model, interval, signal, { context, coverage })
            );
            if (nextLook !== null) {
                return nextLook;
            }
            if (!run.isStopped() && model.status !== MAINTENANCE && monitor.domain_expiry_notification) {
                // A stop does not wait for the lookup, and no alert starts after it. Other monitors share the lookup.
                const observed = domains.observe({ ...monitor, grpcUrl: monitor.grpc_url }, run.isStopped);
                yield* Effect.interruptible(Effect.raceFirst(observed, untilAborted(signal)));
            }
            if (run.isStopped()) {
                return null;
            }

            const storeResult = Effect.fnUntraced(function* (beats: BeatsInTurn) {
                if (run.isStopped()) {
                    return null;
                }
                if (monitor.type === "push") {
                    const missing = yield* recheckPush(beats, monitor, run, interval, maintenances);
                    if (typeof missing === "number") {
                        return missing;
                    }
                    model = missing;
                }
                if (model.status === PENDING && monitor.retry_interval > 0) {
                    interval = monitor.retry_interval;
                }

                const recorded = yield* results.store(
                    beats,
                    {
                        monitor: alertedMonitor(monitor, run),
                        beat: model,
                        previous: run.previousBeat,
                        tolerance: monitor.type === "push" ? PUSH_RESEND_TOLERANCE_MS : RESEND_SCHEDULER_TOLERANCE_MS,
                    },
                    {
                        mayStore: Effect.suspend(() => {
                            logResult(monitor, model, run.retries, interval);
                            return Effect.map(fallsAsleep, (isAsleep) => !isAsleep && !run.isStopped());
                        }),
                        isStopped: run.isStopped,
                    }
                );
                if (!recorded) {
                    return run.isStopped() ? null : asleepDelay;
                }
                const { user_id: owner } = monitor;
                if (recorded.important && owner !== null) {
                    yield* attempt(() => server.sendMaintenanceListByUserID(owner));
                }
                yield* results.publish(monitor, recorded);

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
            check: (monitor: PlainMonitor, run: CheckRun, signal: AbortSignal) =>
                Effect.mapError(check(monitor, run, signal), toRunError),
        };
    });
