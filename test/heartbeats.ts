import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { UP } from "@/constants";
import { heartbeatList } from "@/server/heartbeat-list";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { NewBeat } from "@/server/repositories/heartbeats";
import { Heartbeats } from "@/server/services/heartbeats";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The services of the heartbeats on this store. */
export const heartbeatLayer = (store: SQLiteStore, maxCached = 10_000) =>
    Heartbeats.layerWithLimit(maxCached).pipe(
        Layer.provideMerge(HeartbeatRepository.layer),
        Layer.provideMerge(Sqlite.layerFromStore(store))
    );

/** The time as the database stores it. */
export const storedTime = (time: number) => new Date(time).toISOString().replace("T", " ").replace("Z", "");

/** The heartbeats of a server without its runtime. They hold nothing that has to be closed. */
export function makeHeartbeats(store: SQLiteStore, maxCached?: number) {
    const runtime = ManagedRuntime.make(heartbeatLayer(store, maxCached));
    return {
        store,
        runtime,
        /** The same services, with the same turns and the same uptime in memory. */
        layer: Layer.effectContext(Effect.orDie(runtime.contextEffect)),
        /** Stores a result in the turn of the monitor. */
        record: (monitorID: number, changes: Partial<NewBeat> = {}) =>
            runtime.runPromise(
                Heartbeats.use((heartbeats) =>
                    heartbeats.exclusively(monitorID, (beats) =>
                        beats.record({
                            status: UP,
                            time: storedTime(Date.now()),
                            important: false,
                            msg: "OK",
                            ping: 0,
                            duration: 60,
                            ...changes,
                        })
                    )
                )
            ),
        latest: (monitorID: number) => runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.latest(monitorID))),
        /** The beats as the clients get them, the oldest first. */
        list: (monitorID: number) => runtime.runPromise(heartbeatList(monitorID)),
        stats: (monitorID: number) => runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.stats(monitorID))),
    };
}

export type TestHeartbeats = ReturnType<typeof makeHeartbeats>;
