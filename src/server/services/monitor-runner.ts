import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";

export class MonitorRunError extends Schema.TaggedError<MonitorRunError>()("MonitorRunError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** The parts of the `Monitor` model that starting and stopping needs. */
export interface LoadedMonitor {
    readonly id: number;
    readonly user_id: number | null;
    active: number;
    /** Not set before the first start. */
    isStop?: boolean;
    /** A group above it is paused, so it waits without checking. */
    isAsleep?: boolean;
    /** Resolves once its check has ended, together with the alert of that check. */
    stop(): Promise<void>;
}

export interface StartOptions {
    /** Milliseconds before the first check. */
    readonly firstDelay: number;
    /** Asked before each check. */
    readonly isShuttingDown: () => boolean;
}

interface PromiseMonitors {
    load(monitorID: number): Promise<LoadedMonitor>;
    loadActive(): Promise<ReadonlyArray<LoadedMonitor>>;
    start(monitor: LoadedMonitor, options: StartOptions): Promise<void>;
}

const attempt = <A>(evaluate: () => Promise<A>) =>
    Effect.tryPromise({
        try: evaluate,
        catch: (cause) => new MonitorRunError({ message: errorMessage(cause), cause }),
    });

/** Loads monitors and runs their checks. */
export class MonitorRunner extends Context.Service<
    MonitorRunner,
    {
        load(monitorID: number): Effect.Effect<LoadedMonitor, MonitorRunError>;
        readonly loadActive: Effect.Effect<ReadonlyArray<LoadedMonitor>, MonitorRunError>;
        /** Does not wait for the first check. */
        start(monitor: LoadedMonitor, options: StartOptions): Effect.Effect<void, MonitorRunError>;
        stop(monitor: LoadedMonitor): Effect.Effect<void, MonitorRunError>;
    }
>()("iglo.monitor/services/MonitorRunner") {
    /** Interop with the `Monitor` model until its check loop is rewritten (#112). */
    static readonly layerFromModels = (monitors: PromiseMonitors) =>
        Layer.succeed(MonitorRunner, {
            load: (monitorID) => attempt(() => monitors.load(monitorID)),
            loadActive: attempt(() => monitors.loadActive()),
            start: (monitor, options) => attempt(() => monitors.start(monitor, options)),
            stop: (monitor) => attempt(() => monitor.stop()),
        });
}
