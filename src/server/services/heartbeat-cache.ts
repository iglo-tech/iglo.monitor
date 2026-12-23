import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** The uptime calculators cached in memory by the heartbeat data plane. */
export class HeartbeatCache extends Context.Service<HeartbeatCache, { readonly reset: Effect.Effect<void> }>()(
    "iglo.monitor/services/HeartbeatCache"
) {
    /** Interop with `HeartbeatDataPlane` until #115 replaces it. */
    static readonly layerFromDataPlane = (dataPlane: { reset(): void }) =>
        Layer.succeed(HeartbeatCache, { reset: Effect.sync(() => dataPlane.reset()) });
}
