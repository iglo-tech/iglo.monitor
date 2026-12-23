// @ts-nocheck

/**
 * Handlers for database
 * @param {Socket} socket Socket.io instance
 * @returns {void}
 */
import { checkLogin } from "@/server/socket-auth";
import Database from "@/server/database";
import type { SQLiteStoreContract } from "@/server/db-migrations";

export const databaseSocketHandler = (socket, store: SQLiteStoreContract, sqlitePath: string) => {
    socket.on("getDatabaseSize", async (callback) => {
        try {
            checkLogin(socket);
            callback({
                ok: true,
                size: await Database.getSize(sqlitePath),
            });
        } catch (error) {
            callback({
                ok: false,
                msg: error.message,
            });
        }
    });

    socket.on("shrinkDatabase", async (callback) => {
        try {
            checkLogin(socket);
            await Database.shrink(store);
            callback({
                ok: true,
            });
        } catch (error) {
            callback({
                ok: false,
                msg: error.message,
            });
        }
    });
};
