import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { alertsLayer, makeAlerts } from "@/../test/alerts";
import type { TimezoneServer } from "@/server/alert-details";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { TestHeartbeats } from "@/../test/heartbeats";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { makeMonitorChecks } from "@/server/monitor-check";
import type { CheckRun } from "@/server/monitor-check";
import type { PlainMonitor } from "@/server/monitor-record";
import { Realtime } from "@/server/realtime";
import { MonitorRepository } from "@/server/repositories/monitors";
import { handleApiRequest } from "@/server/routers/api-router";
import { DomainExpiry } from "@/server/services/domain-expiry";
import { ErrorLog } from "@/server/services/error-log";
import { Maintenances } from "@/server/services/maintenances";
import { layerLogging } from "@/server/services/logging";
import { MonitorResults } from "@/server/services/monitor-results";
import { MonitorRunError, MonitorRunner } from "@/server/services/monitor-runner";
import type { LoadedMonitor, StartOptions } from "@/server/services/monitor-runner";
import { MonitorStats } from "@/server/services/monitor-stats";
import { Pushes } from "@/server/services/pushes";
import { SqliteError } from "@/server/services/sqlite";

interface Parts {
    server: unknown;
    heartbeats: TestHeartbeats;
    /** Gets what the pages of an account would get. */
    io?: { to(userID: number): { emit(...event: ReadonlyArray<unknown>): void } };
    alerts?: ReturnType<typeof makeAlerts>;
    gate?: DatabaseMaintenance["Service"];
    /** Without it, no monitor may watch its domain. */
    observeDomain?: DomainExpiry["Service"]["observe"];
    /** Without it, the maintenances of the server count, or none if it has no runtime. */
    isMaintained?: (monitorID: number) => Promise<boolean>;
    /** Whether the monitor was paused or removed meanwhile. */
    isStopped?: () => boolean;
    /** Ends the check as a stop of the monitor does. */
    signal?: AbortSignal;
}

type CheckParts = ReturnType<Parameters<typeof makeMonitorChecks>[0]>;

const isServer = (
    server: unknown
): server is CheckParts["server"] & TimezoneServer & { readonly runtime?: RepositoryRuntime } =>
    typeof server === "object" && server !== null && "getMonitorType" in server;

/** The parts of a check that have no types of their own yet. */
function legacyOf({ server, heartbeats: { store } }: Parts) {
    if (!isServer(server)) {
        throw new TypeError("This is not the server of a check");
    }
    return { server, store };
}

/** Sends what the pages would get to `io`. The statistics are left out, because no page is open. */
class ForwardingAdapter extends BunRealtimeAdapter {
    constructor(readonly io: NonNullable<Parts["io"]>) {
        super();
    }

    override to(userID: number | string | null) {
        return { emit: (...event: ReadonlyArray<unknown>) => this.io.to(Number(userID)).emit(...event) };
    }
}

const nobody = { to: () => ({ emit: () => {} }) };

function maintenancesOf(parts: Parts) {
    const { runtime } = legacyOf(parts).server;
    const ask = <A>(question: (maintenances: Maintenances["Service"]) => Effect.Effect<A, Error>, otherwise: A) =>
        runtime ? Effect.promise(() => runtime.runPromise(Maintenances.use(question))) : Effect.succeed(otherwise);
    return Layer.mock(Maintenances, {
        isOpen: (id) => ask((maintenances) => maintenances.isOpen(id), false),
        covers: (monitorID) =>
            Effect.suspend(() =>
                parts.isMaintained
                    ? Effect.tryPromise({
                          try: async () => parts.isMaintained?.(monitorID) ?? false,
                          catch: (cause) => new SqliteError({ message: String(cause), cause }),
                      })
                    : ask((maintenances) => maintenances.covers(monitorID), false)
            ),
    });
}

/** The services of a server for these checks and pushes. */
function servicesOf(parts: Parts) {
    const { heartbeats, io = nobody, alerts = makeAlerts(heartbeats.store), gate, observeDomain } = parts;
    const realtime = Layer.mock(Realtime, { adapter: new ForwardingAdapter(io) });
    return MonitorResults.layerFromServer(() => legacyOf(parts).server).pipe(
        Layer.provide(Layer.merge(alertsLayer(alerts), Layer.succeed(MonitorStats, { publish: () => Effect.void }))),
        Layer.provide(realtime),
        Layer.provideMerge(gate ? Layer.succeed(DatabaseMaintenance, gate) : DatabaseMaintenance.layer),
        Layer.provideMerge(Layer.mock(DomainExpiry, observeDomain ? { observe: observeDomain } : {})),
        Layer.provideMerge(maintenancesOf(parts)),
        Layer.provideMerge(MonitorRepository.layer),
        Layer.provideMerge(heartbeats.layer),
        Layer.provideMerge(layerLogging)
    );
}

const checksWith = (parts: Parts) => makeMonitorChecks(() => legacyOf(parts));

/**
 * The checks of a monitor without the loop around them. Each one uses the monitor as it is then, and returns the
 * milliseconds until the next.
 */
export function checksOf(monitor: PlainMonitor, parts: Parts) {
    const signal = parts.signal ?? new AbortController().signal;
    let isAsleep = false;
    const run: CheckRun = {
        previousBeat: undefined,
        retries: 0,
        memory: {},
        isStopped: parts.isStopped ?? (() => signal.aborted),
        fallAsleep: () => {
            isAsleep = true;
        },
        wakeUp: () => {
            const wasAsleep = isAsleep;
            isAsleep = false;
            return wasAsleep;
        },
    };
    return () =>
        Effect.runPromise(
            Effect.flatMap(checksWith(parts), ({ check }) => check({ ...monitor }, run, signal)).pipe(
                Effect.provide(servicesOf(parts))
            )
        );
}

/** Answers a request to the push route as the server does. */
export async function answerPush(request: Request, parts: Parts) {
    const layer = Pushes.layer.pipe(Layer.provideMerge(servicesOf(parts)));
    const response = await handleApiRequest(request, {
        runtime: { runPromise: (effect) => Effect.runPromise(Effect.provide(effect, layer)) },
        disableFrameSameOrigin: false,
    });
    if (!response) {
        throw new TypeError("This is not a push");
    }
    return response;
}

interface PromiseChecks {
    areGroupsActive: (monitorID: number) => Promise<boolean>;
    check: (monitor: PlainMonitor, run: CheckRun, signal: AbortSignal) => Promise<number | null>;
}

const errorLog = (record: (error: unknown) => void = () => {}) =>
    Layer.succeed(ErrorLog, { append: () => Effect.void, record: (error) => Effect.sync(() => record(error)) });

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) =>
            new MonitorRunError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
    });

/** The real loop around these checks. Errors go to `record` instead of a file. */
export const runnerLayer = ({ areGroupsActive, check }: PromiseChecks, record?: (error: unknown) => void) =>
    MonitorRunner.layerFromChecks(
        Effect.succeed({
            areGroupsActive: (monitorID) => attempt(() => areGroupsActive(monitorID)),
            check: (monitor, run, signal) => attempt(() => check(monitor, run, signal)),
        })
    ).pipe(Layer.provide(errorLog(record)));

/** The runner of the server for Promise code. */
export function makeRunner(parts: Parts) {
    const runtime = ManagedRuntime.make(
        MonitorRunner.layerFromChecks(checksWith(parts)).pipe(
            Layer.provide(errorLog()),
            Layer.provide(servicesOf(parts))
        )
    );
    const start = (monitor: LoadedMonitor) =>
        runtime.runPromise(
            MonitorRunner.use((runner) => runner.start(monitor, { firstDelay: 0, isShuttingDown: () => false }))
        );
    const stop = (monitor: LoadedMonitor) => runtime.runPromise(MonitorRunner.use((runner) => runner.stop(monitor)));
    return {
        load: (id: number) => runtime.runPromise(MonitorRunner.use((runner) => runner.load(id))),
        start,
        stop,
        /** Starts the monitor, and stops it after its first check. */
        checkOnce: async (monitor: LoadedMonitor) => {
            const { store } = legacyOf(parts);
            const beats = () => store.getCell("SELECT COUNT(*) FROM heartbeat WHERE monitor_id = ?", [monitor.id]);
            const before = await beats();
            await start(monitor);
            while ((await beats()) === before) {
                await Bun.sleep(5);
            }
            await stop(monitor);
        },
        dispose: () => runtime.dispose(),
        [Symbol.asyncDispose]: () => runtime.dispose(),
    };
}

interface PromiseRunner {
    load(id: number): Promise<LoadedMonitor>;
    start(monitor: LoadedMonitor, options: StartOptions): Promise<void>;
    stop(monitor: LoadedMonitor): Promise<void>;
}

/** A runner that checks nothing. A failed stop is a defect, because the real one cannot fail. */
export function fakeRunnerLayer(runner: PromiseRunner) {
    return Layer.succeed(MonitorRunner, {
        load: (id) =>
            Effect.tryPromise({
                try: () => runner.load(id),
                catch: (cause) =>
                    new SqliteError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
            }),
        start: (monitor, options) => Effect.promise(() => runner.start(monitor, options)),
        stop: (monitor) => Effect.promise(() => runner.stop(monitor)),
    });
}
