import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import type * as Effect from "effect/Effect";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type DomainExpiry from "@/server/domain-expiry";
import { MonitorStats } from "@/server/services/monitor-stats";
import type { LegacyStats } from "@/server/services/monitor-stats";

dayjs.extend(utc);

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

export async function findDomainExpiry(
    { type, ...target }: Parameters<LegacyStats["domainExpiry"]>[0],
    settings: Parameters<typeof DomainExpiry.checkSupport>[1],
    runtime: RepositoryRuntime
) {
    const { default: Domains } = await import("@/server/domain-expiry");
    const { domain } = await Domains.checkSupport({ ...target, type: String(type) }, settings);
    const found = domain && (await Domains.findExpiry(domain, runtime));
    return found ? { daysRemaining: found.daysRemaining, expiry: dayjs.utc(found.expiry).toDate() } : null;
}
