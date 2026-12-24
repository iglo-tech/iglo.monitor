// @ts-nocheck
/*
 * For Client Socket
 *
 * The functions read the user ID before they wait, because the client can log out or change its account meanwhile.
 */

/**
 * Send list of notification providers to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<Model[]>} List of notifications
 */
import { ApiKeys } from "@/server/repositories/api-keys";
import { DockerHosts } from "@/server/repositories/docker-hosts";
import { RemoteBrowsers } from "@/server/repositories/remote-browsers";
import { TimeLogger } from "@/server/time-logger";
import { getRuntimeInfo } from "@/server/runtime";

async function sendNotificationList(store, io, socket) {
    const { userID } = socket;
    const timeLogger = new TimeLogger();

    let result = [];
    let list = await store.find("notification", " user_id = ? ", [userID]);

    for (let model of list) {
        let notificationObject = model.export();
        notificationObject.isDefault = notificationObject.is_default === 1;
        notificationObject.active = notificationObject.active === 1;
        result.push(notificationObject);
    }

    io.to(userID).emit("notificationList", result);

    timeLogger.print("Send Notification List");

    return list;
}

/**
 * Send Heartbeat History list to socket
 * @param {Socket} socket Socket.io instance
 * @param {number} monitorID ID of monitor to send heartbeat history
 * @param {boolean} toUser  True = send to all browsers with the same user id, False = send to the current browser only
 * @param {boolean} overwrite Overwrite client-side's heartbeat list
 * @returns {Promise<void>}
 */
async function sendHeartbeatList(heartbeatData, io, socket, monitorID, toUser = false, overwrite = false) {
    const { userID } = socket;
    const result = (await heartbeatData.list(monitorID)).map((model) => model.toJSON());

    if (toUser) {
        io.to(userID).emit("heartbeatList", monitorID, result, overwrite);
    } else if (socket.userID === userID) {
        socket.emit("heartbeatList", monitorID, result, overwrite);
    }
}

/**
 * Important Heart beat list (aka event list)
 * @param {Socket} socket Socket.io instance
 * @param {number} monitorID ID of monitor to send heartbeat history
 * @param {boolean} toUser  True = send to all browsers with the same user id, False = send to the current browser only
 * @param {boolean} overwrite Overwrite client-side's heartbeat list
 * @returns {Promise<void>}
 */
async function sendImportantHeartbeatList(heartbeatData, io, socket, monitorID, toUser = false, overwrite = false) {
    const { userID } = socket;
    const timeLogger = new TimeLogger();

    const list = await heartbeatData.importantPage(userID, monitorID, 0, 500);

    timeLogger.print(`[Monitor: ${monitorID}] sendImportantHeartbeatList`);

    const result = list.map((model) => model.toJSON());

    if (toUser) {
        io.to(userID).emit("importantHeartbeatList", monitorID, result, overwrite);
    } else if (socket.userID === userID) {
        socket.emit("importantHeartbeatList", monitorID, result, overwrite);
    }
}

/**
 * Emit proxy list to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<Model[]>} List of proxies
 */
async function sendProxyList(store, io, socket) {
    const { userID } = socket;
    const timeLogger = new TimeLogger();

    const list = await store.find("proxy", " user_id = ? ", [userID]);
    io.to(userID).emit(
        "proxyList",
        list.map((model) => model.export())
    );

    timeLogger.print("Send Proxy List");

    return list;
}

/**
 * Emit API key list to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<void>}
 */
async function sendAPIKeyList(runtime, io, socket) {
    const { userID } = socket;
    const timeLogger = new TimeLogger();

    const list = await runtime.runPromise(ApiKeys.use((keys) => keys.list(userID)));
    io.to(userID).emit("apiKeyList", list);

    timeLogger.print("Sent API Key List");

    return list;
}

/**
 * Emits the version information to the client.
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<void>}
 */
async function sendInfo(server, settings, versionChecker, socket) {
    const info = {
        primaryBaseURL: await settings.get("primaryBaseURL"),
        serverTimezone: await server.getTimezone(),
        serverTimezoneOffset: server.getTimezoneOffset(),
        version: versionChecker.version,
        latestVersion: versionChecker.latestVersion,
        isContainer: server.config.isContainer,
        dbType: "sqlite",
        runtime: getRuntimeInfo(),
    };

    if (socket.userID) {
        socket.emit("info", info);
    }
}

/**
 * Send list of docker hosts to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<object[]>} The list
 */
async function sendDockerHostList(runtime, io, socket) {
    const { userID } = socket;
    const timeLogger = new TimeLogger();

    const list = await runtime.runPromise(DockerHosts.use((hosts) => hosts.list(userID)));
    io.to(userID).emit("dockerHostList", list);

    timeLogger.print("Send Docker Host List");

    return list;
}

/**
 * Send list of docker hosts to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<object[]>} The list
 */
async function sendRemoteBrowserList(runtime, io, socket) {
    const { userID } = socket;
    const timeLogger = new TimeLogger();

    const list = await runtime.runPromise(RemoteBrowsers.use((browsers) => browsers.list(userID)));
    io.to(userID).emit("remoteBrowserList", list);

    timeLogger.print("Send Remote Browser List");

    return list;
}

/**
 * Send list of monitor types to client
 * @param {Socket} socket Socket.io socket instance
 * @returns {Promise<void>}
 */
async function sendMonitorTypeList(monitorTypeList, io, socket) {
    const result = Object.entries(monitorTypeList).map(([key, type]) => {
        return [
            key,
            {
                supportsConditions: type.supportsConditions,
                conditionVariables: type.conditionVariables.map((v) => {
                    return {
                        id: v.id,
                        operators: v.operators.map((o) => {
                            return {
                                id: o.id,
                                caption: o.caption,
                            };
                        }),
                    };
                }),
            },
        ];
    });

    io.to(socket.userID).emit("monitorTypeList", Object.fromEntries(result));
}

export {
    sendNotificationList,
    sendImportantHeartbeatList,
    sendHeartbeatList,
    sendProxyList,
    sendAPIKeyList,
    sendInfo,
    sendDockerHostList,
    sendRemoteBrowserList,
    sendMonitorTypeList,
};
