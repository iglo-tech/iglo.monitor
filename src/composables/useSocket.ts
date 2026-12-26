import { useToast } from "vue-toastification";
import dayjs from "dayjs";
import { createNativeWebSocket } from "@/util/native-websocket-client";
import { i18n } from "@/i18n";
import { router } from "@/router";
import type { AppState } from "@/stores/app-state";
import { getDevBaseURL } from "@/util/dev-base-url";
import { getToastSuccessTimeout, getToastErrorTimeout } from "@/util-frontend";
import type { Answer, AnsweredName, RequestName, Requests, ServerEvents } from "@/wire/events";

const toast = useToast();

/** The events of the connection itself, which the socket client reports. */
interface ConnectionEvents {
    connect: [];
    /** Some browsers say what went wrong. */
    connect_error: [Event & { message?: string }];
    disconnect: [];
}

type PageEvents = ConnectionEvents & ServerEvents;

/** The socket client with the events that the page and the server know. */
interface PageSocket {
    on<Name extends keyof PageEvents>(event: Name, handler: (...args: PageEvents[Name]) => void): void;
    emit<Name extends RequestName>(
        event: Name,
        ...args: [...args: Requests[Name]["args"], reply?: (answer: Answer<Name>) => void]
    ): void;
    request<Name extends AnsweredName>(
        event: Name,
        args: Requests[Name]["args"]
    ): Promise<{ reply: Answer<Name> } | { lost: "unsent" | "unanswered" }>;
}

interface SocketStore extends AppState {
    storage(): Storage;
    loginByToken(token: string): void;
    clearData(): void;
}

/** The app opens it before it shows any component. */
let socket: PageSocket;

/** The current connection. */
export function getSocket() {
    return socket;
}

/** Sends an event, or keeps it until there is a connection. */
export const socketEmit: PageSocket["emit"] = (event, ...args) => socket.emit(event, ...args);

/** Sends a request that ends with the reply, or when the connection is lost. */
export const socketRequest: PageSocket["request"] = (event, args) => socket.request(event, args);

/** Keeps the app store up to date with what the server sends. */
function registerSocketHandlers(store: SocketStore) {
    const t = i18n.global.t;

    socket.on("info", (info) => {
        store.info = info;
    });

    socket.on("setup", () => {
        void router.push("/setup");
    });

    socket.on("autoLogin", () => {
        store.loggedIn = true;
        store.username = null;
        store.storage().token = "autoLogin";
        store.socket.token = "autoLogin";
        store.allowLoginDialog = false;
        store.connectionLogins++;
    });

    socket.on("loginRequired", () => {
        const token = store.storage().getItem("token");
        if (token && token !== "autoLogin") {
            store.loginByToken(token);
        } else {
            // Authentication can have been enabled while this page had no connection.
            store.storage().removeItem("token");
            store.socket.token = null;
            store.loggedIn = false;
            store.username = null;
            store.allowLoginDialog = true;
        }
    });

    socket.on("monitorList", (data) => {
        store.monitorList = data;
        store.monitorListReceived = true;
    });

    socket.on("updateMonitorIntoList", (data) => {
        Object.entries(data).forEach(([monitorID, updatedMonitor]) => {
            store.monitorList[monitorID] = updatedMonitor;
        });
    });

    socket.on("deleteMonitorFromList", (monitorID) => {
        if (store.monitorList[monitorID]) {
            delete store.monitorList[monitorID];
        }
    });

    socket.on("monitorTypeList", (data) => {
        store.monitorTypeList = data;
    });

    socket.on("maintenanceList", (data) => {
        store.maintenanceList = data;
    });

    socket.on("apiKeyList", (data) => {
        store.apiKeyList = data;
    });

    socket.on("notificationList", (data) => {
        store.notificationList = data;
        store.notificationListIsCurrent = true;
        data.forEach(({ id }) => store.seenNotificationIDs.add(id));
    });

    socket.on("proxyList", (data) => {
        store.proxyList = data.map((item) => {
            item.auth = !!item.auth;
            item.active = !!item.active;
            item.default = !!item.default;

            return item;
        });
    });

    socket.on("dockerHostList", (data) => {
        store.dockerHostList = data;
    });

    socket.on("remoteBrowserList", (data) => {
        store.remoteBrowserList = data;
    });

    socket.on("heartbeat", (data) => {
        if (!(data.monitorID in store.heartbeatList)) {
            store.heartbeatList[data.monitorID] = [];
        }

        store.heartbeatList[data.monitorID].push(data);

        if (store.heartbeatList[data.monitorID].length >= 150) {
            store.heartbeatList[data.monitorID].shift();
        }

        if (data.important) {
            if (store.monitorList[data.monitorID] !== undefined) {
                if (data.status === 0) {
                    toast.error(`[${store.monitorList[data.monitorID].name}] [DOWN] ${data.msg}`, {
                        timeout: getToastErrorTimeout(),
                    });
                } else if (data.status === 1) {
                    toast.success(`[${store.monitorList[data.monitorID].name}] [Up] ${data.msg}`, {
                        timeout: getToastSuccessTimeout(),
                    });
                } else {
                    toast(`[${store.monitorList[data.monitorID].name}] ${data.msg}`);
                }
            }

            store.emitter.emit("newImportantHeartbeat", data);
        }
    });

    socket.on("heartbeatList", (monitorID, data, overwrite = false) => {
        if (!(monitorID in store.heartbeatList) || overwrite) {
            store.heartbeatList[monitorID] = data;
        } else {
            store.heartbeatList[monitorID] = data.concat(store.heartbeatList[monitorID]);
        }
    });

    socket.on("avgPing", (monitorID, data) => {
        store.avgPingList[monitorID] = data;
    });

    socket.on("uptime", (monitorID, type, data) => {
        store.uptimeList[`${monitorID}_${type}`] = data;
    });

    socket.on("certInfo", (monitorID, data) => {
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- Assumes the stored JSON was written by the app; nothing checks it.
        store.tlsInfoList[monitorID] = JSON.parse(data);
    });

    socket.on("domainInfo", (monitorID, daysRemaining, expiresOn) => {
        store.domainInfoList[monitorID] = { daysRemaining, expiresOn };
    });

    socket.on("connect_error", (err) => {
        console.error(`Failed to connect to the backend. WebSocket connect_error: ${err.message || err.type || err}`);
        store.connectionErrorMsg = `${t("Cannot connect to the socket server.")} [${err}] ${t("Reconnecting...")}`;
        store.showReverseProxyGuide = true;
        store.socket.connected = false;
        store.socket.firstConnect = false;
    });

    socket.on("disconnect", () => {
        // oxlint-disable-next-line no-console -- Tells in a bug report when the connection was lost.
        console.log("disconnect");
        store.connectionErrorMsg = `${t("Lost connection to the socket server.")} ${t("Reconnecting...")}`;
        store.socket.connected = false;
        // The list may be out of date until the server sends it again.
        store.monitorListReceived = false;
    });

    socket.on("connect", () => {
        // oxlint-disable-next-line no-console -- Tells in a bug report when the connection was made.
        console.log("Connected to the socket server");
        store.socket.connectCount++;
        store.socket.connected = true;
        store.notificationListIsCurrent = false;
        store.showReverseProxyGuide = false;

        if (store.socket.connectCount >= 2) {
            store.clearData();
        }

        store.socket.firstConnect = false;
    });

    socket.on("cloudflared_installed", (res) => (store.cloudflared.installed = res));
    socket.on("cloudflared_running", (res) => (store.cloudflared.running = res));
    socket.on("cloudflared_message", (res) => (store.cloudflared.message = res));
    socket.on("cloudflared_errorMessage", (res) => (store.cloudflared.errorMessage = res));
    socket.on("cloudflared_token", (res) => (store.cloudflared.cloudflareTunnelToken = res));

    socket.on("initServerTimezone", () => {
        socket.emit("initServerTimezone", dayjs.tz.guess());
    });

    socket.on("refresh", () => {
        location.reload();
    });
}

/** Opens the connection to the server, once. */
export function initSocket(store: SocketStore) {
    if (store.socket.initedSocketIO) {
        return;
    }

    store.socket.initedSocketIO = true;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The client passes on whatever arrives. The server checks its events against the same types.
    socket = createNativeWebSocket(getDevBaseURL() || undefined) as PageSocket;
    registerSocketHandlers(store);
}
