import * as ManagedRuntime from "effect/ManagedRuntime";
import { DatabaseMaintenance, DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";

/** The gate as Promise code sees it. */
export const makeMaintenanceGate = () =>
    new DatabaseMaintenanceCoordinator(ManagedRuntime.make(DatabaseMaintenance.layer));
