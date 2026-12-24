// @ts-nocheck

/**
 * Handlers for database
 * @param {Socket} socket Socket.io instance
 * @returns {void}
 */
import { checkLogin } from "@/server/socket-auth";
import type { AppRuntime } from "@/server/app-runtime";
import { KumaDatabase } from "@/server/services/kuma-database";

export const databaseSocketHandler = (socket, runtime: Pick<AppRuntime, "runPromise">) => {
    socket.on("getDatabaseSize", async (callback) => {
        try {
            checkLogin(socket);
            callback({
                ok: true,
                size: await runtime.runPromise(KumaDatabase.use(({ size }) => size)),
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
            await runtime.runPromise(KumaDatabase.use(({ shrink }) => shrink));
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
