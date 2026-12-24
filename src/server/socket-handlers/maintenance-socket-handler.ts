import type { RepositoryRuntime } from "@/server/app-runtime";
import { log } from "@/server/logger";
import { queueMaintenanceOperation, releaseMaintenance, rescheduleMaintenance } from "@/server/maintenance-schedule";
import type { MaintenanceServer } from "@/server/maintenance-schedule";
import { readMaintenanceInput } from "@/server/maintenance/input";
import { Maintenance } from "@/server/maintenance/maintenance";
import { MaintenanceRepository, newerStart } from "@/server/repositories/maintenances";
import type { MaintenanceValues } from "@/server/repositories/maintenances";
import { errorMessage } from "@/server/services/error-message";
import { checkLogin } from "@/server/socket-auth";

type UserID = number | null;

type MaintenanceSocket = {
    userID: UserID;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

type Ack = (reply: {
    ok: boolean;
    msg?: string;
    msgi18n?: boolean;
    maintenanceID?: number;
    maintenance?: unknown;
    monitors?: ReadonlyArray<{ readonly id: number }>;
}) => void;

const isAck = (value: unknown): value is Ack => typeof value === "function";

/** A client can leave the relations out, and then the reply function comes in their place. */
const readRelations = (second: unknown, third: Ack) =>
    isAck(second) ? { relations: null, callback: second } : { relations: second, callback: third };

type Server = MaintenanceServer & {
    maintenanceList: Record<number, Maintenance | undefined>;
    sendMaintenanceList(socket: { userID: UserID }): Promise<object>;
};

function getOwnedMaintenance({ maintenanceList }: Server, maintenanceID: number, userID: UserID) {
    const maintenance = maintenanceList[maintenanceID];
    if (!maintenance || maintenance.user_id !== userID) {
        throw new Error("Maintenance not found");
    }
    return maintenance;
}

async function getUniqueMonitorIDs(runtime: RepositoryRuntime, items: unknown, userID: UserID) {
    if (!Array.isArray(items)) {
        throw new Error("Invalid relation list");
    }
    const list: Array<unknown> = items;
    const ids = new Set<number>();
    for (const item of list) {
        const id = typeof item === "object" && item !== null && "id" in item ? item.id : undefined;
        if (typeof id !== "number" || !Number.isInteger(id)) {
            throw new Error("Invalid relation id");
        }
        if (
            !(await runtime.runPromise(
                MaintenanceRepository.use((maintenances) => maintenances.ownsMonitor(id, userID))
            ))
        ) {
            throw new Error("Relation not found");
        }
        ids.add(id);
    }
    return [...ids];
}

/** The monitors that a client chose, or null if it did not send any choice. */
async function getChosenMonitorIDs(runtime: RepositoryRuntime, relations: unknown, userID: UserID) {
    if (relations === null) {
        return null;
    }
    if (!relations || typeof relations !== "object") {
        throw new Error("Invalid maintenance relations");
    }
    return getUniqueMonitorIDs(runtime, "monitors" in relations ? relations.monitors : undefined, userID);
}

/** Queues an edit, pause, resume or delete after the earlier operations of the same maintenance. */
async function runMaintenanceOperation<Result>(
    server: Server,
    maintenanceID: number,
    userID: UserID,
    operation: (id: number, maintenance: Maintenance) => Promise<Result>
) {
    const { id } = getOwnedMaintenance(server, maintenanceID, userID);
    // An earlier operation may have replaced or deleted the maintenance.
    return await queueMaintenanceOperation(server, id, async () =>
        operation(id, getOwnedMaintenance(server, id, userID))
    );
}

/**
 * Starts and stores a new maintenance. One that cannot start is refused before anything is stored. The caller holds it,
 * so its jobs do nothing until it is in the list, and from then on an error belongs to its schedule and no longer to
 * this request.
 */
async function addMaintenance(
    runtime: RepositoryRuntime,
    server: Server,
    maintenance: Maintenance,
    monitorIDs: ReadonlyArray<number>
) {
    const values: MaintenanceValues = maintenance.export();
    let id: number;
    try {
        const isWindowOpen = await maintenance.run(runtime, server, true, true);
        const { last_start_date } = maintenance;
        id = await runtime.runPromise(
            MaintenanceRepository.use((maintenances) =>
                maintenances.add(isWindowOpen ? { ...values, last_start_date } : values, monitorIDs)
            )
        );
    } catch (error) {
        maintenance.stop();
        throw error;
    }
    maintenance.id = id;
    server.maintenanceList[id] = maintenance;
    // From here on, other requests can change it. They have to wait for the release.
    await queueMaintenanceOperation(server, id, () => releaseMaintenance(runtime, server, id, maintenance));
    // The timezone of the server may have changed after the start read it.
    await rescheduleMaintenance(runtime, server, id);
    return id;
}

/**
 * Changes and starts a copy of the current row. The copy replaces the running maintenance only after it is stored, so a
 * refused change leaves that one as it is.
 */
async function replaceMaintenance(
    runtime: RepositoryRuntime,
    server: Server,
    id: number,
    running: Maintenance,
    change: (draft: Maintenance) => void,
    monitorIDs: ReadonlyArray<number> | null = null
) {
    const row = await runtime.runPromise(MaintenanceRepository.use((maintenances) => maintenances.find(id)));
    // Clients see fields that were never set differently from NULL, so those stay as the running maintenance has them.
    const stored = Object.entries(row).filter(([, value]) => value !== null);
    const draft = new Maintenance().import(running.export()).import(Object.fromEntries(stored));
    draft.hold();
    try {
        change(draft);
        const isWindowOpen = await draft.run(runtime, server, true, true);
        const { last_start_date, ...values }: MaintenanceValues = draft.export();
        const changed = isWindowOpen ? { ...values, last_start_date } : values;
        await runtime.runPromise(
            MaintenanceRepository.use((maintenances) => maintenances.change(id, changed, monitorIDs))
        );
    } catch (error) {
        draft.stop();
        throw error;
    }
    draft.last_start_date = newerStart(draft.last_start_date, running.last_start_date);
    running.stop();
    server.maintenanceList[id] = draft;
    await releaseMaintenance(runtime, server, id, draft);
}

async function publishMaintenanceList(server: Server, userID: UserID) {
    try {
        await server.sendMaintenanceList({ userID });
    } catch (error) {
        log.error("maintenance", `Could not publish maintenance list: ${errorMessage(error)}`);
    }
}

export const maintenanceSocketHandler = (socket: MaintenanceSocket, runtime: RepositoryRuntime, server: Server) => {
    socket.on("addMaintenance", async (maintenance: unknown, second: unknown, third: Ack) => {
        const { relations, callback } = readRelations(second, third);
        const { userID } = socket;
        let maintenanceID: number;
        try {
            checkLogin(socket);

            log.debug("maintenance", maintenance);

            const monitorIDs = await getChosenMonitorIDs(runtime, relations, userID);
            const model = new Maintenance();
            model.hold();
            model.importInput({ ...readMaintenanceInput(maintenance), user_id: userID });
            maintenanceID = await addMaintenance(runtime, server, model, monitorIDs ?? []);
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
            return;
        }
        callback({
            ok: true,
            msg: "successAdded",
            msgi18n: true,
            maintenanceID,
        });
        await publishMaintenanceList(server, userID);
    });

    socket.on("editMaintenance", async (maintenance: { id: number } | null, second: unknown, third: Ack) => {
        const { relations, callback } = readRelations(second, third);
        const { userID } = socket;
        let maintenanceID: number;
        try {
            checkLogin(socket);

            maintenanceID = await runMaintenanceOperation(
                server,
                maintenance?.id ?? Number.NaN,
                userID,
                async (id, running) => {
                    const monitorIDs = await getChosenMonitorIDs(runtime, relations, userID);
                    await replaceMaintenance(
                        runtime,
                        server,
                        id,
                        running,
                        (draft) => {
                            draft.importInput(readMaintenanceInput(maintenance));
                        },
                        monitorIDs
                    );
                    return id;
                }
            );
        } catch (e) {
            log.error("maintenance", e);
            callback({
                ok: false,
                msg: errorMessage(e),
            });
            return;
        }
        callback({
            ok: true,
            msg: "Saved.",
            msgi18n: true,
            maintenanceID,
        });
        await publishMaintenanceList(server, userID);
    });

    socket.on("addMonitorMaintenance", async (maintenanceID: number, monitors: unknown, callback: Ack) => {
        try {
            checkLogin(socket);

            getOwnedMaintenance(server, maintenanceID, socket.userID);
            const monitorIDs = await getUniqueMonitorIDs(runtime, monitors, socket.userID);
            await runtime.runPromise(
                MaintenanceRepository.use((maintenances) => maintenances.replaceMonitors(maintenanceID, monitorIDs))
            );

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("getMaintenance", async (maintenanceID: number, callback: Ack) => {
        try {
            checkLogin(socket);

            log.debug("maintenance", `Get Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            // The page shows this answer in place of its form, so it is translated.
            const model = server.maintenanceList[maintenanceID];
            if (!model || model.user_id !== socket.userID) {
                callback({ ok: false, msg: "maintenanceNotFound", msgi18n: true });
                return;
            }

            callback({
                ok: true,
                maintenance: await model.toJSON(server),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("getMaintenanceList", async (callback: Ack) => {
        try {
            checkLogin(socket);

            await server.sendMaintenanceList(socket);
            callback({
                ok: true,
            });
        } catch (e) {
            log.error("maintenance", e);
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("getMonitorMaintenance", async (maintenanceID: number, callback: Ack) => {
        try {
            checkLogin(socket);

            getOwnedMaintenance(server, maintenanceID, socket.userID);

            log.debug("maintenance", `Get Monitors for Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            const monitors = await runtime.runPromise(
                MaintenanceRepository.use((maintenances) => maintenances.monitorsOf(maintenanceID))
            );

            callback({
                ok: true,
                monitors,
            });
        } catch (e) {
            log.error("maintenance", e);
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("deleteMaintenance", async (maintenanceID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            log.debug("maintenance", `Delete Maintenance: ${maintenanceID} User ID: ${userID}`);

            await runMaintenanceOperation(server, maintenanceID, userID, async (id, maintenance) => {
                await runtime.runPromise(MaintenanceRepository.use((maintenances) => maintenances.delete(id, userID)));
                maintenance.active = false;
                maintenance.stop();
                delete server.maintenanceList[id];
            });

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });

            await publishMaintenanceList(server, userID);
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("pauseMaintenance", async (maintenanceID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            log.debug("maintenance", `Pause Maintenance: ${maintenanceID} User ID: ${userID}`);

            await runMaintenanceOperation(server, maintenanceID, userID, async (id, maintenance) => {
                await runtime.runPromise(MaintenanceRepository.use((maintenances) => maintenances.pause(id, userID)));
                maintenance.active = false;
                maintenance.stop();
            });

            callback({
                ok: true,
                msg: "successPaused",
                msgi18n: true,
            });

            await publishMaintenanceList(server, userID);
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("resumeMaintenance", async (maintenanceID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            log.debug("maintenance", `Resume Maintenance: ${maintenanceID} User ID: ${userID}`);

            await runMaintenanceOperation(server, maintenanceID, userID, (id, maintenance) =>
                replaceMaintenance(runtime, server, id, maintenance, (draft) => {
                    draft.active = true;
                })
            );

            callback({
                ok: true,
                msg: "successResumed",
                msgi18n: true,
            });

            await publishMaintenanceList(server, userID);
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });
};
