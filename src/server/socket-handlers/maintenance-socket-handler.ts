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
async function prepareStart(store, server) {
    const timezone = await server.getTimezone();
    return async (model) => {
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

/**
 * Runs the edits, pauses, resumes and deletes of one maintenance one after the other, in the order of their requests.
 * An operation opens its transaction itself. Waiting here while a transaction is open could block both forever.
 */
async function runMaintenanceOperation(server, maintenanceID, userID, operation) {
    const { id } = getOwnedMaintenance(server, maintenanceID, userID);
    const previous = server.maintenanceOperations.get(id) ?? Promise.resolve();
    // An earlier operation may have replaced or deleted the maintenance.
    const pending = previous.then(() => operation(getOwnedMaintenance(server, id, userID)));
    const settled = pending.then(
        () => {},
        () => {}
    );
    server.maintenanceOperations.set(id, settled);
    try {
        return await pending;
    } finally {
        if (server.maintenanceOperations.get(id) === settled) {
            server.maintenanceOperations.delete(id);
        }
    }
}

/**
 * Changes and starts a copy of the current row in one transaction. The copy replaces the running maintenance only after
 * the commit, so a refused change leaves that one as it is.
 */
async function replaceMaintenance(store, server, model, change) {
    const start = await prepareStart(store, server);
    const transaction = await store.begin();
    let draft;
    try {
        const row: Record<string, string | number | null> | null = await transaction.getRow(
            "SELECT * FROM maintenance WHERE id = ?",
            [model.id]
        );
        if (!row) {
            throw new Error("Maintenance not found");
        }
        // Clients see fields that were never set differently from NULL, so those stay as the running maintenance has them.
        const stored = Object.entries(row).filter(([, value]) => value !== null);
        draft = store.createModel("maintenance").import(model.export()).import(Object.fromEntries(stored));
        await change(draft, transaction);
        await start(draft);
        await transaction.saveModel(draft);
        await transaction.commit();
    } catch (error) {
        draft?.stop();
        await transaction.rollback();
        throw error;
    }
    // The job may have opened a window meanwhile. Its write follows after the transaction.
    if ((model.last_start_date ?? "") > (draft.last_start_date ?? "")) {
        draft.last_start_date = model.last_start_date;
    }
    model.stop();
    server.maintenanceList[model.id] = draft;
}

/** Runs a statement that returns the rows it changes, and refuses the request if there are none. */
async function changeRow(store, sql, params) {
    const rows = await store.getAll(sql, params);
    if (rows.length === 0) {
        throw new Error("Maintenance not found");
    }
}

async function publishMaintenanceList(server, userID) {
    try {
        await server.sendMaintenanceList({ userID });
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
        const { userID } = socket;
        let model;
        let transaction;
        let maintenanceID;
        try {
            checkLogin(socket);

            log.debug("maintenance", maintenance);

            const relationIDs = await validateRelations(store, relations, userID);
            model = await Maintenance.jsonToModel(store.createModel("maintenance"), maintenance);
            model.user_id = userID;
            const start = await prepareStart(store, server);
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
            if (await start(model)) {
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
        await publishMaintenanceList(server, userID);
    });

    // Edit a maintenance
    socket.on("editMaintenance", async (maintenance, relations, callback) => {
        if (typeof relations === "function") {
            callback = relations;
            relations = null;
        }
        const { userID } = socket;
        let maintenanceID;
        try {
            checkLogin(socket);

            maintenanceID = await runMaintenanceOperation(server, maintenance?.id, userID, async (model) => {
                const relationIDs = await validateRelations(store, relations, userID);
                await replaceMaintenance(store, server, model, async (draft, transaction) => {
                    await Maintenance.jsonToModel(draft, maintenance);
                    if (relationIDs) {
                        await writeRelations(
                            transaction,
                            model.id,
                            relationIDs.monitorIDs,
                            "monitor_maintenance",
                            "monitor_id"
                        );
                    }
                });
                return model.id;
            });
        } catch (e) {
            log.error("maintenance", e);
            callback({
                ok: false,
                msg: e.message,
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

            // The page shows this answer in place of its form, so it is translated.
            const model = server.getMaintenance(maintenanceID);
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
            const { userID } = socket;

            log.debug("maintenance", `Delete Maintenance: ${maintenanceID} User ID: ${userID}`);

            await runMaintenanceOperation(server, maintenanceID, userID, async (maintenance) => {
                await changeRow(store, "DELETE FROM maintenance WHERE id = ? AND user_id = ? RETURNING id", [
                    maintenance.id,
                    userID,
                ]);
                maintenance.active = false;
                maintenance.stop();
                delete server.maintenanceList[maintenance.id];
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
                msg: e.message,
            });
        }
    });

    socket.on("pauseMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            log.debug("maintenance", `Pause Maintenance: ${maintenanceID} User ID: ${userID}`);

            await runMaintenanceOperation(server, maintenanceID, userID, async (maintenance) => {
                await changeRow(store, "UPDATE maintenance SET active = 0 WHERE id = ? AND user_id = ? RETURNING id", [
                    maintenance.id,
                    userID,
                ]);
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
                msg: e.message,
            });
        }
    });

    socket.on("resumeMaintenance", async (maintenanceID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            log.debug("maintenance", `Resume Maintenance: ${maintenanceID} User ID: ${userID}`);

            await runMaintenanceOperation(server, maintenanceID, userID, (maintenance) =>
                replaceMaintenance(store, server, maintenance, (draft) => {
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
                msg: e.message,
            });
        }
    });
};
