// @ts-nocheck

import Maintenance from "@/server/model/maintenance";
import { checkLogin } from "@/server/socket-auth";
import { log } from "@/server/logger";

function getOwnedMaintenance(server, maintenanceID, userID) {
    const maintenance = server.getMaintenance(maintenanceID);
    if (!maintenance || maintenance.user_id !== userID) {
        throw new Error("Maintenance not found");
    }
    return maintenance;
}

async function getUniqueRelationIDs(store, items, userID) {
    if (!Array.isArray(items)) {
        throw new Error("Invalid relation list");
    }
    const ids = [...new Set(items.map((item) => item?.id))];
    for (const id of ids) {
        if (!Number.isInteger(id)) {
            throw new Error("Invalid relation id");
        }
        if (!(await store.findOne("monitor", " id = ? AND user_id = ? ", [id, userID]))) {
            throw new Error("Relation not found");
        }
    }
    return ids;
}

async function writeRelations(store, maintenanceID, ids, table, foreignKey) {
    await store.exec(`DELETE FROM ${table} WHERE maintenance_id = ?`, [maintenanceID]);
    for (const id of ids) {
        const model = store.createModel(table);
        model.import({ maintenance_id: maintenanceID, [foreignKey]: id });
        await store.saveModel(model);
    }
}

async function replaceRelations(store, maintenanceID, ids, table, foreignKey) {
    const transaction = await store.begin();
    try {
        await writeRelations(transaction, maintenanceID, ids, table, foreignKey);
        await transaction.commit();
    } catch (error) {
        await transaction.rollback();
        throw error;
    }
}

async function validateRelations(store, relations, userID) {
    if (relations === null) {
        return null;
    }
    if (!relations || typeof relations !== "object") {
        throw new Error("Invalid maintenance relations");
    }
    return {
        monitorIDs: await getUniqueRelationIDs(store, relations.monitors, userID),
    };
}

/**
 * Starting a maintenance reads the timezone of the server from the store. Inside a transaction that read would wait for
 * the transaction, and the transaction for the read. So this reads it now, for the start that follows in the transaction.
 * The start reports whether it changed the model, which then has to be saved through the transaction.
 */
async function prepareStart(store, server, model) {
    const timezone = await model.getTimezone(server);
    return async () => {
        let starting = true;
        // The jobs of the maintenance keep this object, and later runs need the timezone of that time.
        const startServer = {
            getTimezone: () => (starting ? timezone : server.getTimezone()),
            sendMaintenanceListByUserID: (userID) => server.sendMaintenanceListByUserID(userID),
        };
        try {
            return await model.run(store, startServer, true, true);
        } finally {
            starting = false;
        }
    };
}

async function publishMaintenanceList(server, socket) {
    try {
        await server.sendMaintenanceList(socket);
    } catch (error) {
        log.error("maintenance", `Could not publish maintenance list: ${error.message}`);
    }
}

/**
 * Handlers for Maintenance
 * @param {Socket} socket Socket.io instance
 * @returns {void}
 */
export const maintenanceSocketHandler = (socket, store, server) => {
    // Add a new maintenance
    socket.on("addMaintenance", async (maintenance, relations, callback) => {
        if (typeof relations === "function") {
            callback = relations;
            relations = null;
        }
        let model;
        let transaction;
        let maintenanceID;
        try {
            checkLogin(socket);

            log.debug("maintenance", maintenance);

            const relationIDs = await validateRelations(store, relations, socket.userID);
            model = await Maintenance.jsonToModel(store.createModel("maintenance"), maintenance);
            model.user_id = socket.userID;
            const start = await prepareStart(store, server, model);
            transaction = await store.begin();
            maintenanceID = await transaction.saveModel(model);
            if (relationIDs) {
                await writeRelations(
                    transaction,
                    maintenanceID,
                    relationIDs.monitorIDs,
                    "monitor_maintenance",
                    "monitor_id"
                );
            }
            if (await start()) {
                await transaction.saveModel(model);
            }
            await transaction.commit();
            transaction = null;
        } catch (e) {
            model?.stop();
            await transaction?.rollback();
            callback({
                ok: false,
                msg: e.message,
            });
            return;
        }
        server.maintenanceList[maintenanceID] = model;
        callback({
            ok: true,
            msg: "successAdded",
            msgi18n: true,
            maintenanceID,
        });
        await publishMaintenanceList(server, socket);
    });

    // Edit a maintenance
    socket.on("editMaintenance", async (maintenance, relations, callback) => {
        if (typeof relations === "function") {
            callback = relations;
            relations = null;
        }
        let model;
        let draft;
        try {
            checkLogin(socket);

            model = getOwnedMaintenance(server, maintenance?.id, socket.userID);
            const relationIDs = await validateRelations(store, relations, socket.userID);
            draft = await Maintenance.jsonToModel(store.createModel("maintenance").import(model.export()), maintenance);
            const start = await prepareStart(store, server, draft);
            const transaction = await store.begin();
            try {
                model.stop();
                await transaction.saveModel(draft);
                if (relationIDs) {
                    await writeRelations(
                        transaction,
                        draft.id,
                        relationIDs.monitorIDs,
                        "monitor_maintenance",
                        "monitor_id"
                    );
                }
                if (await start()) {
                    await transaction.saveModel(draft);
                }
                await transaction.commit();
            } catch (error) {
                draft.stop();
                await transaction.rollback();
                await model.run(store, server, true, true);
                throw error;
            }
        } catch (e) {
            log.error("maintenance", e);
            callback({
                ok: false,
                msg: e.message,
            });
            return;
        }
        server.maintenanceList[model.id] = draft;
        callback({
            ok: true,
            msg: "Saved.",
            msgi18n: true,
            maintenanceID: model.id,
        });
        await publishMaintenanceList(server, socket);
    });

    // Add a new monitor_maintenance
    socket.on("addMonitorMaintenance", async (maintenanceID, monitors, callback) => {
        try {
            checkLogin(socket);

            getOwnedMaintenance(server, maintenanceID, socket.userID);
            const monitorIDs = await getUniqueRelationIDs(store, monitors, socket.userID);

            await replaceRelations(store, maintenanceID, monitorIDs, "monitor_maintenance", "monitor_id");

            callback({
                ok: true,
                msg: "successAdded",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("getMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);

            log.debug("maintenance", `Get Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            let model = getOwnedMaintenance(server, maintenanceID, socket.userID);

            callback({
                ok: true,
                maintenance: await model.toJSON(server),
            });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("getMaintenanceList", async (callback) => {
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
                msg: e.message,
            });
        }
    });

    socket.on("getMonitorMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);

            getOwnedMaintenance(server, maintenanceID, socket.userID);

            log.debug("maintenance", `Get Monitors for Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            let monitors = await store.getAll(
                "SELECT monitor.id FROM monitor_maintenance mm JOIN monitor ON mm.monitor_id = monitor.id WHERE mm.maintenance_id = ? ",
                [maintenanceID]
            );

            callback({
                ok: true,
                monitors,
            });
        } catch (e) {
            log.error("maintenance", e);
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("deleteMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);

            log.debug("maintenance", `Delete Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            const maintenance = getOwnedMaintenance(server, maintenanceID, socket.userID);
            await store.exec("DELETE FROM maintenance WHERE id = ? AND user_id = ? ", [maintenanceID, socket.userID]);
            maintenance.active = false;
            maintenance.stop();
            delete server.maintenanceList[maintenanceID];

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });

            await publishMaintenanceList(server, socket);
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("pauseMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);

            log.debug("maintenance", `Pause Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            let maintenance = getOwnedMaintenance(server, maintenanceID, socket.userID);

            const active = maintenance.active;
            maintenance.active = false;
            try {
                await store.saveModel(maintenance);
            } catch (error) {
                maintenance.active = active;
                throw error;
            }
            maintenance.stop();

            callback({
                ok: true,
                msg: "successPaused",
                msgi18n: true,
            });

            await publishMaintenanceList(server, socket);
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("resumeMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);

            log.debug("maintenance", `Resume Maintenance: ${maintenanceID} User ID: ${socket.userID}`);

            const maintenance = getOwnedMaintenance(server, maintenanceID, socket.userID);
            const start = await prepareStart(store, server, maintenance);
            const transaction = await store.begin();
            const { active, last_start_date: lastStartDate } = maintenance;
            try {
                // It can be deleted or replaced by an edit while this waits for the transaction.
                if (getOwnedMaintenance(server, maintenanceID, socket.userID) !== maintenance) {
                    throw new Error("Maintenance was changed, try again");
                }
                maintenance.active = true;
                await start();
                await transaction.saveModel(maintenance);
                await transaction.commit();
            } catch (error) {
                maintenance.stop();
                maintenance.active = active;
                maintenance.last_start_date = lastStartDate;
                await transaction.rollback();
                if (server.getMaintenance(maintenanceID) === maintenance) {
                    await maintenance.run(store, server, false, true);
                }
                throw error;
            }

            callback({
                ok: true,
                msg: "successResumed",
                msgi18n: true,
            });

            await publishMaintenanceList(server, socket);
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });
};
