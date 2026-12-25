import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { alertsLayer, makeAlerts } from "@/../test/alerts";
import { heartbeatServicesOf } from "@/../test/heartbeats";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import type { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { makeMonitorChecks } from "@/server/monitor-check";
import type { CheckedMonitor, CheckRun } from "@/server/monitor-check";
import { pushModels } from "@/server/push-models";
import { Realtime } from "@/server/realtime";
import { handleApiRequest } from "@/server/routers/api-router";
import { ErrorLog } from "@/server/services/error-log";
import { layerLogging } from "@/server/services/logging";
import { MonitorResults } from "@/server/services/monitor-results";
import { MonitorRunError, MonitorRunner } from "@/server/services/monitor-runner";
import type { LoadedMonitor, MonitorModel, StartOptions } from "@/server/services/monitor-runner";
import { MonitorStats } from "@/server/services/monitor-stats";
import { Pushes } from "@/server/services/pushes";
import type { SQLiteModel } from "@/server/sqlite-model";
import type { SQLiteStore } from "@/server/sqlite-store";

interface Parts {
    server: unknown;
    /** Made by `makeHeartbeatData`. */
    heartbeatData: HeartbeatDataPlane;
    /** Gets what the pages of an account would get. */
    io?: { to(userID: number): { emit(...event: ReadonlyArray<unknown>): void } };
    alerts?: ReturnType<typeof makeAlerts>;
    gate?: DatabaseMaintenance["Service"];
    /** Whether the monitor was paused or removed meanwhile. */
    isStopped?: () => boolean;
}

type Models = Parameters<typeof pushModels>;
type CheckParts = ReturnType<Parameters<typeof makeMonitorChecks>[0]>;

const isMonitor = (model: unknown): model is CheckedMonitor & MonitorModel =>
    typeof model === "object" && model !== null && "normalizeRuntimeConfig" in model;

const isServer = (server: unknown): server is CheckParts["server"] & ReturnType<Models[1]> =>
    typeof server === "object" && server !== null && "getMonitorType" in server;

const hasModels = (store: SQLiteStore): store is SQLiteStore & CheckParts["store"] & Models[0] => store.isOpen();

/** The parts of a check that have no types of their own yet. */
function legacyOf({ server, heartbeatData: { store } }: Parts) {
    if (!isServer(server) || !hasModels(store)) {
        throw new TypeError("These are not the server and the store of a check");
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

/** The services of a server for these checks and pushes. */
function servicesOf({ heartbeatData, io = nobody, alerts = makeAlerts(heartbeatData.store), gate }: Parts) {
    const realtime = Layer.mock(Realtime, { adapter: new ForwardingAdapter(io) });
    return MonitorResults.layer.pipe(
        Layer.provide(Layer.merge(alertsLayer(alerts), Layer.succeed(MonitorStats, { publish: () => Effect.void }))),
        Layer.provide(realtime),
        Layer.provideMerge(gate ? Layer.succeed(DatabaseMaintenance, gate) : DatabaseMaintenance.layer),
        Layer.provideMerge(heartbeatServicesOf(heartbeatData)),
        Layer.provideMerge(layerLogging)
    );
}

function requireMonitor(model: unknown) {
    if (!isMonitor(model)) {
        throw new TypeError("This monitor was not loaded from the store");
    }
    return model;
}

const checksWith = (parts: Parts) => makeMonitorChecks(() => legacyOf(parts));

/** The checks of a monitor without the loop around them. Each one returns the milliseconds until the next. */
export function checksOf(model: SQLiteModel | null, parts: Parts) {
    const monitor = requireMonitor(model);
    monitor.normalizeRuntimeConfig();
    const { signal } = new AbortController();
    let isAsleep = false;
    const run: CheckRun = {
        previousBeat: undefined,
        retries: 0,
        isStopped: parts.isStopped ?? (() => false),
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
            Effect.flatMap(checksWith(parts), ({ check }) => check(monitor, run, signal)).pipe(
                Effect.provide(servicesOf(parts))
            )
        );
}

/** Answers a request to the push route as the server does. */
export async function answerPush(request: Request, parts: Parts) {
    const { server, store } = legacyOf(parts);
    const layer = Pushes.layerFromModels(pushModels(store, () => server)).pipe(Layer.provideMerge(servicesOf(parts)));
    const response = await handleApiRequest(request, {
        runtime: { runPromise: (effect) => Effect.runPromise(Effect.provide(effect, layer)) },
        disableFrameSameOrigin: false,
    });
    if (!response) {
        throw new TypeError("This is not a push");
    }
    return response;
}

interface PromiseMonitors {
    load: (monitorID: number) => Promise<MonitorModel>;
    areGroupsActive: (monitorID: number) => Promise<boolean>;
    check: (model: MonitorModel, run: CheckRun, signal: AbortSignal) => Promise<number | null>;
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
export const runnerLayer = ({ load, areGroupsActive, check }: PromiseMonitors, record?: (error: unknown) => void) =>
    MonitorRunner.layerFromModels({
        load,
        makeChecks: Effect.succeed({
            areGroupsActive: (monitorID) => attempt(() => areGroupsActive(monitorID)),
            check: (model, run, signal) => attempt(() => check(model, run, signal)),
        }),
    }).pipe(Layer.provide(errorLog(record)));

/** The runner of the server for Promise code. */
export function makeRunner(parts: Parts) {
    const { store } = legacyOf(parts);
    const runtime = ManagedRuntime.make(
        MonitorRunner.layerFromModels({
            load: async (id) => requireMonitor(await store.load("monitor", id)),
            makeChecks: checksWith(parts),
        }).pipe(Layer.provide(errorLog()), Layer.provide(servicesOf(parts)))
    );
    return {
        load: (id: number) => runtime.runPromise(MonitorRunner.use((runner) => runner.load(id))),
        start: (monitor: LoadedMonitor) =>
            runtime.runPromise(
                MonitorRunner.use((runner) => runner.start(monitor, { firstDelay: 0, isShuttingDown: () => false }))
            ),
        stop: (monitor: LoadedMonitor) => runtime.runPromise(MonitorRunner.use((runner) => runner.stop(monitor))),
        dispose: () => runtime.dispose(),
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
        load: (id) => attempt(() => runner.load(id)),
        start: (monitor, options) => Effect.promise(() => runner.start(monitor, options)),
        stop: (monitor) => Effect.promise(() => runner.stop(monitor)),
    });
}
