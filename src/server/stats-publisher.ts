import type * as Effect from "effect/Effect";
import { MonitorStats } from "@/server/services/monitor-stats";

/** The part of the runtime of the server that tells the pages. */
type Runtime = { runPromise<A, E>(effect: Effect.Effect<A, E, MonitorStats>): Promise<A> };

/** The statistics for code that still works with promises. */
export interface StatsPublisher {
    /** See `MonitorStats.publish`. */
    publish(userID: number, monitorID: number | string): Promise<void>;
}

export const makeStatsPublisher = (runtime: Runtime): StatsPublisher => ({
    publish: (userID, monitorID) => runtime.runPromise(MonitorStats.use((stats) => stats.publish(userID, monitorID))),
});
