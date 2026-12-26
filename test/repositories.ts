import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { repositories } from "@/server/app-runtime";
import { VersionChecker } from "@/server/check-version";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { VapidKeys } from "@/server/notifications/vapid-keys";
import { AuthLimits } from "@/server/services/auth-limits";
import { DomainExpiry } from "@/server/services/domain-expiry";
import { Maintenances } from "@/server/services/maintenances";
import type { MaintenanceServer } from "@/server/services/maintenances";
import { Rdap } from "@/server/services/rdap";
import { SettingsSaves } from "@/server/services/settings-saves";
import { SettingsStore } from "@/server/services/settings-store";
import { MonitorStats } from "@/server/services/monitor-stats";
import { Setup } from "@/server/services/setup";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

const noServer: MaintenanceServer = { getTimezone: async () => "UTC", sendMaintenanceListByUserID: async () => ({}) };

/** The repositories and the login of a server without its runtime. It sends no statistics and looks for no new version. Dispose of them before the store closes. */
export const makeRepositories = (store: SQLiteStore, serverOf = () => noServer) =>
    ManagedRuntime.make(
        Layer.mergeAll(
            AuthLimits.layer,
            DomainExpiry.layerFromLegacy({ deliver: async () => {} }).pipe(
                Layer.provide(Rdap.layer.pipe(Layer.provideMerge(SettingsStore.layer)))
            ),
            Maintenances.layerFromServer(serverOf),
            Layer.succeed(MonitorStats, { publish: () => Effect.void }),
            SettingsSaves.layer,
            Setup.layer,
            Layer.succeed(VersionChecker, { latestVersion: Effect.succeed<string | null>(null), start: Effect.void }),
            VapidKeys.layer.pipe(Layer.provide(SettingsStore.layer))
        ).pipe(
            Layer.provideMerge(DatabaseMaintenance.layer),
            Layer.provideMerge(repositories),
            Layer.provideMerge(Sqlite.layerFromStore(store))
        )
    );
