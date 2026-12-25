import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type DomainExpiry from "@/server/domain-expiry";
import type { LegacyStats } from "@/server/services/monitor-stats";

dayjs.extend(utc);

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
