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

async function getUniqueRelationIDs(store, items, table, userID = null) {
    if (!Array.isArray(items)) {
        throw new Error("Invalid relation list");
    }
    const ids = [...new Set(items.map((item) => item?.id))];
    for (const id of ids) {
        if (!Number.isInteger(id)) {
            throw new Error("Invalid relation id");
        }
        const condition = userID === null ? " id = ? " : " id = ? AND user_id = ? ";
        const params = userID === null ? [id] : [id, userID];
        if (!(await store.findOne(table, condition, params))) {
            throw new Error("Relation not found");
        }
    }
    return ids;
}

async function writeRelations(store, maintenanceID, ids, table, foreignKey) {
    await store.exec(`DELETE FROM ${table} WHERE maintenance_id = ?`, [maintenanceID]);
    for (const id of ids) {
        const bean = store.dispense(table);
        bean.import({ maintenance_id: maintenanceID, [foreignKey]: id });
        await store.store(bean);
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
        monitorIDs: await getUniqueRelationIDs(store, relations.monitors, "monitor", userID),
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
        let bean;
        let transaction;
        let maintenanceID;
        try {
            checkLogin(socket);

            log.debug("maintenance", maintenance);

            const relationIDs = await validateRelations(store, relations, socket.userID);
            bean = await Maintenance.jsonToBean(store.dispense("maintenance"), maintenance);
            bean.user_id = socket.userID;
            transaction = await store.begin();
            maintenanceID = await transaction.store(bean);
            if (relationIDs) {
                await writeRelations(
                    transaction,
                    maintenanceID,
                    relationIDs.monitorIDs,
                    "monitor_maintenance",
                    "monitor_id"
                );
            }
            await bean.run(store, server, true, true);
            await transaction.commit();
            transaction = null;
        } catch (e) {
            bean?.stop();
            await transaction?.rollback();
            callback({
                ok: false,
                msg: e.message,
            });
            return;
        }
        server.maintenanceList[maintenanceID] = bean;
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
        let bean;
        let draft;
        try {
            checkLogin(socket);

            bean = getOwnedMaintenance(server, maintenance?.id, socket.userID);
            const relationIDs = await validateRelations(store, relations, socket.userID);
            draft = await Maintenance.jsonToBean(store.dispense("maintenance").import(bean.export()), maintenance);
            const transaction = await store.begin();
            try {
                bean.stop();
                await transaction.store(draft);
                if (relationIDs) {
                    await writeRelations(
                        transaction,
                        draft.id,
                        relationIDs.monitorIDs,
                        "monitor_maintenance",
                        "monitor_id"
                    );
                }
                await draft.run(store, server, true, true);
                await transaction.commit();
            } catch (error) {
                draft.stop();
                await transaction.rollback();
                await bean.run(store, server, true, true);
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
        server.maintenanceList[bean.id] = draft;
        callback({
            ok: true,
            msg: "Saved.",
            msgi18n: true,
            maintenanceID: bean.id,
        });
        await publishMaintenanceList(server, socket);
    });

    // Add a new monitor_maintenance
    socket.on("addMonitorMaintenance", async (maintenanceID, monitors, callback) => {
        try {
            checkLogin(socket);

            getOwnedMaintenance(server, maintenanceID, socket.userID);
            const monitorIDs = await getUniqueRelationIDs(store, monitors, "monitor", socket.userID);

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

            let bean = getOwnedMaintenance(server, maintenanceID, socket.userID);

            callback({
                ok: true,
                maintenance: await bean.toJSON(server),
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
                await store.store(maintenance);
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

            let maintenance = getOwnedMaintenance(server, maintenanceID, socket.userID);

            const active = maintenance.active;
            maintenance.active = true;
            try {
                await store.store(maintenance);
                await maintenance.run(store, server, true, true);
            } catch (error) {
                maintenance.stop();
                maintenance.active = active;
                await store.store(maintenance);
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
