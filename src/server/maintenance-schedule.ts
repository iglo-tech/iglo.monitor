import { log } from "@/server/logger";
import { readableError } from "@/server/readable-error";
import type { SQLiteStore } from "@/server/sqlite-store";

interface ScheduledMaintenance {
    id: number;
    user_id: number;
    active: boolean | number;
    last_start_date: string | null;
    /** `timezone` is the one that the jobs were made for. */
    modelMeta: { timezone?: string };
    getTimezone(server: MaintenanceServer): Promise<string>;
    run(store: SQLiteStore, server: MaintenanceServer, throwError: boolean, recovery: boolean): Promise<boolean>;
}

export interface MaintenanceServer {
    maintenanceList: Record<number, ScheduledMaintenance | undefined>;
    maintenanceOperations: Map<number, Promise<void>>;
    getTimezone(): Promise<string>;
    sendMaintenanceListByUserID(userID: number): Promise<object>;
}

/**
 * Runs the operations of one maintenance one after the other, in the order of the calls. An operation opens its
 * transaction itself. Waiting here while a transaction is open could block both forever.
 */
export async function queueMaintenanceOperation<Result>(
    { maintenanceOperations }: Pick<MaintenanceServer, "maintenanceOperations">,
    id: number,
    operation: () => Promise<Result>
): Promise<Result> {
    const previous = maintenanceOperations.get(id) ?? Promise.resolve();
    const pending = previous.then(operation);
    const settled = pending.then(
        () => {},
        () => {}
    );
    maintenanceOperations.set(id, settled);
    try {
        return await pending;
    } finally {
        if (maintenanceOperations.get(id) === settled) {
            maintenanceOperations.delete(id);
        }
    }
}

/**
 * Starts a maintenance again if its jobs were made for another timezone than it has now, like a start of the server
 * does. One with a timezone of its own stays as it is. A failure is logged, so that it stops nothing else.
 * @returns The owner if it was started again
 */
export async function rescheduleMaintenance(store: SQLiteStore, server: MaintenanceServer, id: number) {
    try {
        return await queueMaintenanceOperation(server, id, async () => {
            // An earlier operation may have replaced, paused or deleted it.
            const maintenance = server.maintenanceList[id];
            if (!maintenance?.active || (await maintenance.getTimezone(server)) === maintenance.modelMeta.timezone) {
                return null;
            }
            if (await maintenance.run(store, server, false, true)) {
                const { last_start_date } = maintenance;
                await store.saveModel(store.createModel("maintenance").import({ id, last_start_date }));
            }
            return maintenance.user_id;
        });
    } catch (error) {
        log.error("maintenance", `Could not reschedule maintenance ${id}: ${readableError(error).message}`);
        return null;
    }
}

/** Call this after every change of the server timezone. It tells the owners about their rescheduled maintenances. */
export async function rescheduleMaintenances(store: SQLiteStore, server: MaintenanceServer) {
    const ids = Object.keys(server.maintenanceList).map(Number);
    const owners = await Promise.all(ids.map((id) => rescheduleMaintenance(store, server, id)));
    for (const owner of new Set(owners)) {
        if (owner !== null) {
            await server.sendMaintenanceListByUserID(owner).catch((error: unknown) => {
                log.error("maintenance", `Could not publish maintenance list: ${readableError(error).message}`);
            });
        }
    }
}
