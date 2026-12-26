import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { MonitorLifecycle } from "@/server/services/monitor-lifecycle";

type FakeLifecycle = Partial<MonitorLifecycle["Service"]>;

/** The services of a runtime with a stand-in for the service that runs the monitors. It holds nothing of its own. */
export const withMonitorLifecycle = <R, E>(runtime: ManagedRuntime.ManagedRuntime<R, E>, lifecycle: FakeLifecycle) =>
    ManagedRuntime.make(
        Layer.merge(Layer.effectContext(Effect.orDie(runtime.contextEffect)), Layer.mock(MonitorLifecycle, lifecycle))
    );
