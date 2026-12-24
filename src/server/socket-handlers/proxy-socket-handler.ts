// @ts-nocheck

import { checkLogin } from "@/server/socket-auth";
import { Proxy } from "@/server/proxy";
import { sendProxyList } from "@/server/client";

/**
 * Handlers for proxy
 * @param {Socket} socket Socket.io instance
 * @returns {void}
 */
export const proxySocketHandler = (socket, store, io, server, monitors) => {
    socket.on("addProxy", async (proxy, proxyID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            const proxyModel = await Proxy.save(store, proxy, proxyID, userID);
            await sendProxyList(store, io, { userID });

            if (proxy.applyExisting) {
                await Proxy.reloadProxy(store, await monitors.loaded());
                await server.sendMonitorList({ userID });
            }

            callback({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                id: proxyModel.id,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });

    socket.on("deleteProxy", async (proxyID, callback) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await Proxy.delete(store, proxyID, userID);
            await sendProxyList(store, io, { userID });
            await Proxy.reloadProxy(store, await monitors.loaded());

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: e.message,
            });
        }
    });
};
