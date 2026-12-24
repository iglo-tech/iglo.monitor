import { log } from "@/server/logger";
import { readableError } from "@/server/readable-error";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import type { RepositoryRuntime } from "@/server/app-runtime";

interface ScheduledMaintenance {
    id: number;
    user_id: number;
    active: boolean | number;
    last_start_date: string | number | null | undefined;
    /** `timezone` is the one that the jobs were made for. */
    modelMeta: { timezone?: string };
    getTimezone(server: MaintenanceServer): Promise<string>;
    run(
        runtime: RepositoryRuntime,
        server: Pick<MaintenanceServer, "getTimezone" | "sendMaintenanceListByUserID">,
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

/**
 * Starts a stored maintenance again, and stores the start of a window that is already open. The start stops the jobs
 * first. If it could not read the timezone after that, an open window would have no end, so the caller reads it before.
 */
async function startMaintenance(
    runtime: RepositoryRuntime,
    server: MaintenanceServer,
    id: number,
    maintenance: Pick<ScheduledMaintenance, "run" | "last_start_date">,
    timezone: string
) {
    let isStarting = true;
    // The jobs keep this object, and they need the timezone of the moment when they run.
    const startServer = {
        getTimezone: async () => (isStarting ? timezone : server.getTimezone()),
        sendMaintenanceListByUserID: (userID: number) => server.sendMaintenanceListByUserID(userID),
    };
    const isStartRecorded = await maintenance.run(runtime, startServer, false, true);
    isStarting = false;
    if (isStartRecorded) {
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
    maintenance: Pick<ScheduledMaintenance, "modelMeta" | "run" | "last_start_date"> & { release(): boolean }
) {
    const { timezone } = maintenance.modelMeta;
    if (!maintenance.release() || timezone === undefined) {
        return;
    }
    try {
        await startMaintenance(runtime, server, id, maintenance, timezone);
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
            if (!maintenance?.active) {
                return;
            }
            const timezone = await maintenance.getTimezone(server);
            if (timezone === maintenance.modelMeta.timezone) {
                return;
            }
            owner = maintenance.user_id;
            await startMaintenance(runtime, server, id, maintenance, timezone);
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
