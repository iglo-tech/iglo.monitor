import { defineStore } from "pinia";
import { watch } from "vue";
import { useToast } from "vue-toastification";
import jwtDecode from "@/util/jwt-decode";
import { createEventEmitter } from "@/util/event-emitter";
import { getSocket, initSocket, socketEmit } from "@/composables/useSocket";
import { request } from "@/composables/requests";
import { updateFaviconBadge } from "@/util/favicon-badge";
import { getDevBaseURL } from "@/util/dev-base-url";
import { i18n } from "@/i18n";

import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";
import type { AppState } from "@/stores/app-state";
import type { Answer, AnsweredName, Heartbeat, ID, Requests } from "@/wire/events";

const toast = useToast();
const env = process.env.NODE_ENV || "production";

let watchersInitialized = false;

interface State extends AppState {
    remember: boolean;
}

/**
 * Gets the reply of the server. Without a connection it waits for the next one. If the connection is lost after sending,
 * it is never called.
 */
type OnAnswer<Name extends AnsweredName> = (answer: Answer<Name>) => void;
/** Gets the reply of the server, or a refusal if the connection is lost. */
type OnEnd<Name extends AnsweredName> = (result: Awaited<ReturnType<typeof request<Name>>>) => void;

/** What a toast needs of a reply. */
interface Shown {
    ok: boolean;
    /** With `msgi18n`, a key of the translations, with the values for its placeholders if it has some. */
    msg?: string | { key: string; values: Array<string> };
    msgi18n?: boolean;
}

/** How many monitors have each status. */
interface Stats {
    active: number;
    up: number;
    down: number;
    maintenance: number;
    pending: number;
    unknown: number;
    pause: number;
}

interface Badge {
    text: string;
    color: string;
}

/** By the ID of the monitor. */
interface Badges {
    [monitorID: string]: Badge;
}

export const useAppStore = defineStore("app", {
    state: (): State => ({
        info: {},
        socket: {
            token: null,
            firstConnect: true,
            connected: false,
            connectCount: 0,
            initedSocketIO: false,
        },
        username: null,
        remember: localStorage.remember !== "0",
        allowLoginDialog: false,
        loggedIn: false,
        /** Counts the logins that the server has accepted at the start of a connection. */
        connectionLogins: 0,
        monitorList: {},
        /** A monitor that is missing from `monitorList` is unknown until then. */
        monitorListReceived: false,
        monitorTypeList: {},
        maintenanceList: {},
        apiKeyList: [],
        heartbeatList: {},
        avgPingList: {},
        uptimeList: {},
        tlsInfoList: {},
        domainInfoList: {},
        notificationList: [],
        // Whether the list came over the current connection
        notificationListIsCurrent: false,
        // Every notification that a list had since the page was opened
        seenNotificationIDs: new Set(),
        dockerHostList: [],
        remoteBrowserList: [],
        proxyList: [],
        connectionErrorMsg: "",
        showReverseProxyGuide: true,
        cloudflared: {
            cloudflareTunnelToken: "",
            installed: null,
            running: false,
            message: "",
            errorMessage: "",
            currentPassword: "",
        },
        emitter: createEventEmitter(),
    }),

    getters: {
        usernameFirstChar(state): string {
            if (typeof state.username === "string" && state.username.length >= 1) {
                // An emoji is more than one unit of a string.
                return Array.from(state.username)[0].toUpperCase();
            }
            return "🐻";
        },

        lastHeartbeatList(state) {
            const result: Record<string, Heartbeat | undefined> = {};

            for (const monitorID in state.heartbeatList) {
                const index = state.heartbeatList[monitorID].length - 1;
                result[monitorID] = state.heartbeatList[monitorID][index];
            }

            return result;
        },

        statusList(): Badges {
            const result: Badges = {};
            const t = i18n.global.t;

            const unknown = {
                text: t("Unknown"),
                color: "secondary",
            };

            for (const monitorID in this.lastHeartbeatList) {
                const lastHeartBeat = this.lastHeartbeatList[monitorID];

                if (!lastHeartBeat) {
                    result[monitorID] = unknown;
                } else if (lastHeartBeat.status === UP) {
                    result[monitorID] = {
                        text: t("Up"),
                        color: "primary",
                    };
                } else if (lastHeartBeat.status === DOWN) {
                    result[monitorID] = {
                        text: t("Down"),
                        color: "danger",
                    };
                } else if (lastHeartBeat.status === PENDING) {
                    result[monitorID] = {
                        text: t("Pending"),
                        color: "warning",
                    };
                } else if (lastHeartBeat.status === MAINTENANCE) {
                    result[monitorID] = {
                        text: t("statusMaintenance"),
                        color: "maintenance",
                    };
                } else {
                    result[monitorID] = unknown;
                }
            }

            return result;
        },

        stats(): Stats {
            const result = {
                active: 0,
                up: 0,
                down: 0,
                maintenance: 0,
                pending: 0,
                unknown: 0,
                pause: 0,
            };

            for (const monitorID in this.monitorList) {
                const beat = this.lastHeartbeatList[monitorID];
                const monitor = this.monitorList[monitorID];

                if (monitor && !monitor.active) {
                    result.pause++;
                } else if (beat) {
                    result.active++;
                    if (beat.status === UP) {
                        result.up++;
                    } else if (beat.status === DOWN) {
                        result.down++;
                    } else if (beat.status === PENDING) {
                        result.pending++;
                    } else if (beat.status === MAINTENANCE) {
                        result.maintenance++;
                    } else {
                        result.unknown++;
                    }
                } else {
                    result.unknown++;
                }
            }

            return result;
        },

        baseURL(state): string {
            if (state.info.primaryBaseURL) {
                return state.info.primaryBaseURL;
            }

            if (env === "development" || localStorage.dev === "dev") {
                return getDevBaseURL();
            }
            return location.protocol + "//" + location.host;
        },
    },

    actions: {
        initConnectionErrorMsg() {
            const t = i18n.global.t;
            this.connectionErrorMsg = `${t("Cannot connect to the socket server.")} ${t("Reconnecting...")}`;
        },

        initSocketIO() {
            initSocket(this);
        },

        storage(): Storage {
            return this.remember ? localStorage : sessionStorage;
        },

        getSocket() {
            return getSocket();
        },

        applyTranslation(msg: NonNullable<Shown["msg"]>): string {
            const t = i18n.global.t;
            if (typeof msg === "object") {
                return t(msg.key, msg.values);
            }
            return t(msg);
        },

        toastRes(res: Shown) {
            if (res.msgi18n && res.msg !== undefined) {
                res.msg = this.applyTranslation(res.msg);
            }

            if (res.ok) {
                toast.success(res.msg);
            } else {
                toast.error(res.msg);
            }
        },

        toastSuccess(msg: string) {
            toast.success(i18n.global.t(msg));
        },

        toastError(msg: string) {
            toast.error(i18n.global.t(msg));
        },

        login(username: string, password: string, token: string, callback: OnEnd<"login">) {
            void request("login", [{ username, password, token }], "repeat").then((res) => {
                if (res.ok && "token" in res) {
                    this.storage().token = res.token;
                    this.socket.token = res.token;
                    this.loggedIn = true;
                    this.username = jwtDecode(res.token).username;

                    history.pushState({}, "");
                }

                callback(res);
            });
        },

        loginByToken(token: string) {
            socketEmit("loginByToken", token, (res) => {
                this.allowLoginDialog = true;

                if (!res.ok) {
                    this.logout();
                } else {
                    this.loggedIn = true;
                    // Another tab can have stored the token of another account meanwhile.
                    this.username = jwtDecode(token).username;
                    this.socket.token = token;
                    this.connectionLogins++;
                }
            });
        },

        logout() {
            socketEmit("logout", () => {});
            this.storage().removeItem("token");
            this.socket.token = null;
            this.loggedIn = false;
            this.username = null;
            this.monitorListReceived = false;
            this.notificationListIsCurrent = false;
            this.clearData();
        },

        getMonitorList(callback: OnAnswer<"getMonitorList"> = () => {}) {
            socketEmit("getMonitorList", callback);
        },

        getMaintenanceList(callback: OnAnswer<"getMaintenanceList"> = () => {}) {
            socketEmit("getMaintenanceList", callback);
        },

        add(monitor: Requests["add"]["args"][0], callback: OnEnd<"add">) {
            void request("add", [monitor], "add").then(callback);
        },

        addMaintenance(
            maintenance: Requests["addMaintenance"]["args"][0],
            relations: Requests["addMaintenance"]["args"][1],
            callback: OnEnd<"addMaintenance">
        ) {
            void request("addMaintenance", [maintenance, relations], "add").then(callback);
        },

        deleteMonitor(monitorID: number, deleteChildren: boolean, callback: OnAnswer<"deleteMonitor">) {
            socketEmit("deleteMonitor", monitorID, deleteChildren, callback);
        },

        deleteMaintenance(maintenanceID: ID, callback: OnAnswer<"deleteMaintenance">) {
            socketEmit("deleteMaintenance", maintenanceID, callback);
        },

        addAPIKey(key: Requests["addAPIKey"]["args"][0], callback: OnEnd<"addAPIKey">) {
            void request("addAPIKey", [key], "addKey").then(callback);
        },

        deleteAPIKey(keyID: ID, callback: OnAnswer<"deleteAPIKey">) {
            socketEmit("deleteAPIKey", keyID, callback);
        },

        clearData() {
            // oxlint-disable-next-line no-console -- Tells in a bug report why the bars are empty.
            console.log("reset heartbeat list");
            this.heartbeatList = {};
        },

        clearEvents(monitorID: number, callback: OnAnswer<"clearEvents">) {
            socketEmit("clearEvents", monitorID, callback);
        },

        clearHeartbeats(monitorID: number, callback: OnAnswer<"clearHeartbeats">) {
            socketEmit("clearHeartbeats", monitorID, callback);
        },

        clearStatistics(callback: OnAnswer<"clearStatistics">) {
            socketEmit("clearStatistics", callback);
        },

        getMonitorChartData(
            monitorID: number,
            period: Requests["getMonitorChartData"]["args"][1],
            callback: OnAnswer<"getMonitorChartData">
        ) {
            socketEmit("getMonitorChartData", monitorID, period, callback);
        },
    },
});

/** Opens the connection, and keeps the badge of the favicon, the version of the page and `remember` up to date. */
export function initAppStoreWatchers() {
    if (watchersInitialized) {
        return;
    }
    watchersInitialized = true;

    const store = useAppStore();
    store.initConnectionErrorMsg();
    store.initSocketIO();

    watch(
        () => store.stats.down,
        (to, from) => {
            if (to !== from) {
                updateFaviconBadge(to);
            }
        }
    );

    watch(
        () => store.info.version,
        (to, from) => {
            if (from && from !== to) {
                window.location.reload();
            }
        }
    );

    watch(
        () => store.remember,
        (remember) => {
            localStorage.remember = remember ? "1" : "0";
        }
    );
}
