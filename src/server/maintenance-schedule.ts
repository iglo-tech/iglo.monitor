import { log } from "@/server/logger";
import { readableError } from "@/server/readable-error";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import type { RepositoryRuntime } from "@/server/app-runtime";

interface ScheduledMaintenance {
    id: number;
    user_id: number;
    active: boolean | number;
    last_start_date: string | null;
    /** `timezone` is the one that the jobs were made for. */
    modelMeta: { timezone?: string };
    getTimezone(server: MaintenanceServer): Promise<string>;
    run(
        runtime: RepositoryRuntime,
        server: MaintenanceServer,
        throwError: boolean,
        recovery: boolean
    ): Promise<boolean>;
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

/** Starts a stored maintenance, and stores the start of a window that is already open. */
async function startMaintenance(
    runtime: RepositoryRuntime,
    server: MaintenanceServer,
    id: number,
    maintenance: Pick<ScheduledMaintenance, "run" | "last_start_date">
) {
    if (await maintenance.run(runtime, server, false, true)) {
        const { last_start_date } = maintenance;
        await runtime.runPromise(
            MaintenanceRepository.use((maintenances) => maintenances.saveStart(id, { last_start_date }))
        );
    }
}

/**
 * Lets the jobs of a maintenance work, once it is stored and in the list. A failure to make up for a job that was due
 * before is logged, because the change itself is stored.
 */
export async function releaseMaintenance(
    runtime: RepositoryRuntime,
    server: MaintenanceServer,
    id: number,
    maintenance: Pick<ScheduledMaintenance, "getTimezone" | "run" | "last_start_date"> & { release(): boolean }
) {
    if (!maintenance.release()) {
        return;
    }
    try {
        // A start stops the jobs first, so the timezone has to be readable before that.
        await maintenance.getTimezone(server);
        await startMaintenance(runtime, server, id, maintenance);
    } catch (error) {
        log.error("maintenance", `Could not start maintenance ${id} again: ${readableError(error).message}`);
    }
}

/**
 * Starts a maintenance again if its jobs were made for another timezone than it has now, like a start of the server
 * does. One with a timezone of its own stays as it is. A failure is logged, so that it stops nothing else.
 * @returns The owner if it was started again, also if that failed
 */
export async function rescheduleMaintenance(
    runtime: RepositoryRuntime,
    server: MaintenanceServer,
    id: number
): Promise<number | null> {
    let owner: number | null = null;
    try {
        await queueMaintenanceOperation(server, id, async () => {
            // An earlier operation may have replaced, paused or deleted it.
            const maintenance = server.maintenanceList[id];
            if (!maintenance?.active || (await maintenance.getTimezone(server)) === maintenance.modelMeta.timezone) {
                return;
            }
            owner = maintenance.user_id;
            await startMaintenance(runtime, server, id, maintenance);
        });
    } catch (error) {
        log.error("maintenance", `Could not reschedule maintenance ${id}: ${readableError(error).message}`);
    }
    return owner;
}

/**
 * Call this after every change of the server timezone. It tells the owners about their rescheduled maintenances.
 * @returns The owners who got the new list
 */
export async function rescheduleMaintenances(runtime: RepositoryRuntime, server: MaintenanceServer) {
    const ids = Object.keys(server.maintenanceList).map(Number);
    const owners = await Promise.all(ids.map((id) => rescheduleMaintenance(runtime, server, id)));
    const informed = new Set<number>();
    for (const owner of new Set(owners)) {
        if (owner !== null) {
            await server.sendMaintenanceListByUserID(owner).then(
                () => informed.add(owner),
                (error: unknown) => {
                    log.error("maintenance", `Could not publish maintenance list: ${readableError(error).message}`);
                }
            );
        }
    }
    return informed;
}
