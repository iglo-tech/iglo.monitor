import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { HeartbeatDataPlane } from "@/server/heartbeat-data-plane";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { Heartbeats } from "@/server/services/heartbeats";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

interface Options {
    /** The time in milliseconds, instead of that of the system. */
    now?: () => number;
    maxCached?: number;
}

/** The services of the heartbeats on this store. */
export const heartbeatLayer = (store: SQLiteStore, maxCached = 10_000) =>
    Heartbeats.layerWithLimit(maxCached).pipe(
        Layer.provideMerge(HeartbeatRepository.layer),
        Layer.provideMerge(Sqlite.layerFromStore(store))
    );

/** The heartbeats of a server without its runtime. They hold nothing that has to be closed. */
export function makeHeartbeatData(store: SQLiteStore, { now, maxCached }: Options = {}) {
    const runtime = ManagedRuntime.make(heartbeatLayer(store, maxCached));
    if (!now) {
        return new HeartbeatDataPlane(store, runtime);
    }
    return new HeartbeatDataPlane(store, {
        runPromise: (effect, options) =>
            runtime.runPromise(
                Clock.clockWith((clock) =>
                    Effect.provideService(effect, Clock.Clock, {
                        currentTimeMillisUnsafe: now,
                        currentTimeMillis: Effect.sync(now),
                        currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
                        currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
                        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
                        monotonicTimeNanos: clock.monotonicTimeNanos,
                        sleep: (duration) => clock.sleep(duration),
                    })
                ),
                options
            ),
    });
}
