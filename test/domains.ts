import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { DomainRepository } from "@/server/repositories/domains";
import { NotificationLinkRepository } from "@/server/repositories/notification-links";
import type { LinkedNotification } from "@/server/repositories/notification-links";
import { DomainExpiry } from "@/server/services/domain-expiry";
import type { DomainTarget } from "@/server/services/domain-expiry";
import { layerLoggingWith } from "@/server/services/logging";
import { Rdap } from "@/server/services/rdap";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

type Deliver = Parameters<typeof DomainExpiry.layerFromLegacy>[0]["deliver"];

interface Parts {
    readonly deliver?: Deliver;
    /** Instead of the notifications that the database links to a monitor. */
    readonly linked?: (monitorID: number) => ReadonlyArray<LinkedNotification>;
    /** Instead of the servers in the internet. */
    readonly rdap?: Rdap["Service"];
}

/** The domains of a server without its runtime. Dispose of them before the store closes. */
export function makeDomains(store: SQLiteStore, { deliver = async () => {}, linked, rdap }: Parts = {}) {
    const logged: Array<{ module: string; level: string; parts: ReadonlyArray<unknown> }> = [];
    const links = linked
        ? Layer.mock(NotificationLinkRepository, { list: (monitorID) => Effect.sync(() => linked(monitorID)) })
        : NotificationLinkRepository.layer;
    const runtime = ManagedRuntime.make(
        DomainExpiry.layerFromLegacy({ deliver }).pipe(
            Layer.provide(rdap ? Layer.succeed(Rdap, rdap) : Rdap.layer),
            Layer.provideMerge(SettingsStore.layer),
            Layer.provide(Layer.merge(DomainRepository.layer, links)),
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provideMerge(layerLoggingWith((module, level, ...parts) => logged.push({ module, level, parts })))
        )
    );
    const observe = (...[monitor, isStopped]: Parameters<DomainExpiry["Service"]["observe"]>) =>
        DomainExpiry.use((domains) => domains.observe(monitor, isStopped)).pipe(
            Effect.provide(Layer.effectContext(Effect.orDie(runtime.contextEffect)))
        );
    return {
        logged,
        observe,
        /** Waits also for the alerts. */
        check: (...seen: Parameters<typeof observe>) =>
            runtime.runPromise(Effect.flatMap(observe(...seen), ({ sent }) => sent)),
        support: (target: DomainTarget) => runtime.runPromise(DomainExpiry.use((domains) => domains.support(target))),
        find: (target: DomainTarget) => runtime.runPromise(DomainExpiry.use((domains) => domains.find(target))),
        setLimits: (limits: unknown) =>
            runtime.runPromise(
                SettingsStore.use((settings) => settings.set("domainExpiryNotifyDays", limits, "general"))
            ),
        dispose: () => runtime.dispose(),
    };
}
