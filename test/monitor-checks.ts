import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { checkMonitor } from "@/server/monitor-check";
import { makeAlerts } from "@/../test/alerts";
import { noStats } from "@/../test/stats";
import type { CheckContext, CheckedMonitor } from "@/server/monitor-check";
import { areGroupsActive } from "@/server/monitor-tree";
import { ErrorLog } from "@/server/services/error-log";
import { MonitorRunError, MonitorRunner } from "@/server/services/monitor-runner";
import type { LoadedMonitor, MonitorModel, StartOptions } from "@/server/services/monitor-runner";
import type { SQLiteModel } from "@/server/sqlite-model";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The server and the heartbeats have no types of their own yet. */
interface Context {
    io: unknown;
    server: object;
    heartbeatData: object;
    alerts?: CheckContext["alerts"];
    stats?: CheckContext["stats"];
    runHeartbeatWrite?: CheckContext["runHeartbeatWrite"];
}

const isMonitor = (model: unknown): model is CheckedMonitor & MonitorModel =>
    typeof model === "object" && model !== null && "normalizeRuntimeConfig" in model;

const isCheckContext = (context: Context): context is Context & CheckContext =>
    "getMonitorType" in context.server && "commitWrite" in context.heartbeatData;

const hasStore = (context: Context): context is Context & { heartbeatData: { store: SQLiteStore } } =>
    "store" in context.heartbeatData;

function storeOf(context: Context) {
    if (!hasStore(context)) {
        throw new TypeError("These are not the heartbeats of a server");
    }
    return context.heartbeatData.store;
}

function completeContext(context: Context): CheckContext {
    const complete = {
        alerts: makeAlerts(storeOf(context)),
        stats: noStats,
        runHeartbeatWrite: <T>(_signal: AbortSignal, operation: () => Promise<T>) => operation(),
        ...context,
    };
    if (!isCheckContext(complete)) {
        throw new TypeError("These are not the server and the heartbeats of a check");
    }
    return complete;
}

function requireMonitor(model: unknown) {
    if (!isMonitor(model)) {
        throw new TypeError("This monitor was not loaded from the store");
    }
    return model;
}

/** The checks of a monitor without the loop around them. Each one returns the milliseconds until the next. */
export function checksOf(model: SQLiteModel | null, parts: Context) {
    const context = completeContext(parts);
    const monitor = requireMonitor(model);
    monitor.normalizeRuntimeConfig();
    const { signal } = new AbortController();
    let isAsleep = false;
    const run = {
        previousBeat: null,
        retries: 0,
        isStopped: () => false,
        fallAsleep: () => {
            isAsleep = true;
        },
        wakeUp: () => {
            const wasAsleep = isAsleep;
            isAsleep = false;
            return wasAsleep;
        },
    };
    return () => checkMonitor(monitor, run, signal, context);
}

type Models = Parameters<typeof MonitorRunner.layerFromModels>[0];

/** The real loop around these checks. Errors go to `record` instead of a file. */
export const runnerLayer = (models: Models, record: (error: unknown) => void = () => {}) =>
    MonitorRunner.layerFromModels(models).pipe(
        Layer.provide(
            Layer.succeed(ErrorLog, { append: () => Effect.void, record: (error) => Effect.sync(() => record(error)) })
        )
    );

/** The runner of the server for Promise code. */
export function makeRunner(store: SQLiteStore, parts: Context) {
    const context = completeContext(parts);
    const runtime = ManagedRuntime.make(
        runnerLayer({
            load: async (id) => requireMonitor(await store.load("monitor", id)),
            areGroupsActive: (id) => areGroupsActive(store, id),
            check: (model, run, signal) => checkMonitor(requireMonitor(model), run, signal, context),
        })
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

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) =>
            new MonitorRunError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
    });

/** A runner that checks nothing. A failed stop is a defect, because the real one cannot fail. */
export function fakeRunnerLayer(runner: PromiseRunner) {
    return Layer.succeed(MonitorRunner, {
        load: (id) => attempt(() => runner.load(id)),
        start: (monitor, options) => Effect.promise(() => runner.start(monitor, options)),
        stop: (monitor) => Effect.promise(() => runner.stop(monitor)),
    });
}
