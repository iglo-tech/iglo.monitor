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

/** Runs effects with the time that `now` returns, and waits by the real clock. */
const withClock = (runtime: ReturnType<typeof makeRuntime>, now: () => number): Pick<typeof runtime, "runPromise"> => ({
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

const runtimes = new WeakMap<HeartbeatDataPlane, ReturnType<typeof makeRuntime>>();

const makeRuntime = (store: SQLiteStore, maxCached?: number) => ManagedRuntime.make(heartbeatLayer(store, maxCached));

/** The services behind the result of `makeHeartbeatData`, with the same turns and the same uptime in memory. */
export function heartbeatRuntimeOf(data: HeartbeatDataPlane) {
    const runtime = runtimes.get(data);
    if (!runtime) {
        throw new TypeError("These heartbeats were not made by `makeHeartbeatData`");
    }
    return runtime;
}

export const heartbeatServicesOf = (data: HeartbeatDataPlane) =>
    Layer.effectContext(Effect.orDie(heartbeatRuntimeOf(data).contextEffect));

/** The heartbeats of a server without its runtime. They hold nothing that has to be closed. */
export function makeHeartbeatData(store: SQLiteStore, { now, maxCached }: Options = {}) {
    const runtime = makeRuntime(store, maxCached);
    const data = new HeartbeatDataPlane(store, now ? withClock(runtime, now) : runtime);
    runtimes.set(data, runtime);
    return data;
}
