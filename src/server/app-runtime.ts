import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import type { Arguments } from "@/server/args";
import { VersionChecker } from "@/server/check-version";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { HttpListener } from "@/server/http-listener";
import { ListenerTls } from "@/server/listener-tls";
import { makeMonitorChecks } from "@/server/monitor-check";
import type { CheckContext } from "@/server/monitor-check";
import { Notifications } from "@/server/notifications/notifications";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { VapidKeys } from "@/server/notifications/vapid-keys";
import { Realtime } from "@/server/realtime";
import { AccountRepository } from "@/server/repositories/accounts";
import { ApiKeyRepository } from "@/server/repositories/api-keys";
import { CertificateRepository } from "@/server/repositories/certificates";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import { DomainRepository } from "@/server/repositories/domains";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { MonitorRepository } from "@/server/repositories/monitors";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import { NotificationRepository } from "@/server/repositories/notifications";
import { ProxyRepository } from "@/server/repositories/proxies";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import { SessionRepository } from "@/server/repositories/sessions";
import { TagRepository } from "@/server/repositories/tags";
import { AppConfig } from "@/server/services/app-config";
import { AuthLimits } from "@/server/services/auth-limits";
import { DataDirectory } from "@/server/services/data-directory";
import { DatabaseTemplate } from "@/server/services/database-template";
import { DomainExpiry } from "@/server/services/domain-expiry";
import { ErrorLog } from "@/server/services/error-log";
import { FrontendFiles } from "@/server/services/frontend-files";
import { Heartbeats } from "@/server/services/heartbeats";
import { KumaDatabase } from "@/server/services/kuma-database";
import { layerLogging } from "@/server/services/logging";
import { Maintenances } from "@/server/services/maintenances";
import { MonitorAlerts } from "@/server/services/monitor-alerts";
import { MonitorCertificates } from "@/server/services/monitor-certificates";
import { MonitorLifecycle } from "@/server/services/monitor-lifecycle";
import { MonitorResults } from "@/server/services/monitor-results";
import { MonitorRunner } from "@/server/services/monitor-runner";
import { MonitorStats } from "@/server/services/monitor-stats";
import { Pushes } from "@/server/services/pushes";
import { Rdap } from "@/server/services/rdap";
import { SettingsSaves } from "@/server/services/settings-saves";
import { SettingsStore } from "@/server/services/settings-store";
import { Setup } from "@/server/services/setup";
import type { Sqlite } from "@/server/services/sqlite";
import { Tunnel } from "@/server/services/tunnel";
import { recordStartFailure } from "@/server/start-failure";

interface LegacyInstances {
    store: Parameters<typeof KumaDatabase.layerFromStore>[0];
    checks: () => CheckContext;
    timezone: Parameters<typeof MonitorResults.layerFromServer>[0];
    alerts: Parameters<typeof MonitorAlerts.layerFromLegacy>[0];
    certificates: Parameters<typeof MonitorCertificates.layerFromLegacy>[0];
    domains: Parameters<typeof DomainExpiry.layerFromLegacy>[0];
    maintenances: Parameters<typeof Maintenances.layerFromServer>[0];
}

/** The tables of `kuma.db` that services read and write. */
export const repositories = Layer.mergeAll(
    AccountRepository.layer,
    ApiKeyRepository.layer,
    CertificateRepository.layer,
    DockerHostRepository.layer,
    DomainRepository.layer,
    HeartbeatRepository.layer,
    MaintenanceRepository.layer,
    MonitorRepository.layer,
    NotificationLinkRepository.layer,
    NotificationRepository.layer,
    ProxyRepository.layer,
    RemoteBrowserRepository.layer,
    SessionRepository.layer,
    TagRepository.layer
);

/**
 * The composition root of the Effect services. The server entry calls it once, with the arguments of the
 * process and the instances that are not rewritten yet; a rewrite replaces its `layerFrom...` line with a
 * real layer.
 */
export function makeAppRuntime(
    args: Arguments,
    { store, checks, timezone, alerts, certificates, domains, maintenances }: LegacyInstances
) {
    const foundation = Layer.mergeAll(ErrorLog.layer, DatabaseMaintenance.layer, DatabaseTemplate.layer).pipe(
        Layer.provideMerge(DataDirectory.layer),
        Layer.provideMerge(AppConfig.layerFromArgs(args)),
        Layer.provideMerge(layerLogging)
    );
    // Each one is built after the one below it: a wrong certificate stops the start before the database is upgraded.
    const database = KumaDatabase.layerFromStore(store).pipe(
        Layer.provideMerge(FrontendFiles.layer),
        Layer.provideMerge(ListenerTls.layer),
        Layer.provideMerge(Layer.effectDiscard(DataDirectory.use(({ create }) => create))),
        recordStartFailure
    );
    const services = Layer.mergeAll(
        AuthLimits.layer,
        DataRetention.layer,
        MonitorCertificates.layerFromLegacy(certificates),
        MonitorLifecycle.layer,
        Notifications.layer.pipe(Layer.provide(OutgoingHttp.layer)),
        Pushes.layer,
        Tunnel.layer,
        SettingsSaves.layer,
        Setup.layer,
        VapidKeys.layer,
        VersionChecker.layer
    ).pipe(
        Layer.provide(MonitorRunner.layerFromChecks(makeMonitorChecks(checks))),
        Layer.provide(MonitorResults.layerFromServer(timezone)),
        Layer.provideMerge(Maintenances.layerFromServer(maintenances)),
        Layer.provideMerge(Layer.merge(MonitorAlerts.layerFromLegacy(alerts), MonitorStats.layer)),
        Layer.provideMerge(DomainExpiry.layerFromLegacy(domains).pipe(Layer.provide(Rdap.layer))),
        Layer.provideMerge(Realtime.layer),
        Layer.provideMerge(Layer.merge(Heartbeats.layer, SettingsStore.layer)),
        Layer.provideMerge(repositories),
        Layer.provideMerge(database),
        Layer.provideMerge(foundation)
    );
    return ManagedRuntime.make(HttpListener.layer.pipe(Layer.provideMerge(services)));
}

/** What a socket handler needs to call a repository, or several of them in one transaction. */
export type RepositoryRuntime = ManagedRuntime.ManagedRuntime<
    Layer.Success<typeof repositories> | DomainExpiry | Maintenances | Sqlite | VersionChecker,
    unknown
>;

/** What Promise-based code needs to call a service: `runtime.runPromise(DataRetention.use(...))`. */
export type AppRuntime = ReturnType<typeof makeAppRuntime>;
