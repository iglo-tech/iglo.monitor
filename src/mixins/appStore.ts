import { mapActions, mapState } from "pinia";
import { useAppStore } from "@/stores/app";

const values = [
    "allowLoginDialog",
    "avgPingList",
    "connectionErrorMsg",
    "dockerHostList",
    "domainInfoList",
    "emitter",
    "info",
    "lastHeartbeatList",
    "loggedIn",
    "monitorList",
    "monitorTypeList",
    "notificationList",
    "proxyList",
    "remoteBrowserList",
    "showReverseProxyGuide",
    "socket",
    "statusList",
    "tlsInfoList",
    "username",
    "usernameFirstChar",
] as const;

const actions = [
    "add",
    "clearEvents",
    "clearHeartbeats",
    "deleteMonitor",
    "getSocket",
    "logout",
    "toastError",
    "toastRes",
    "toastSuccess",
] as const;

export type AppStore = ReturnType<typeof useAppStore>;
/** What components read as `$root.<name>`. */
export type RootStore = Readonly<Pick<AppStore, (typeof values)[number]>> & Pick<AppStore, (typeof actions)[number]>;

/** Gives every component the app store, and `$root` the parts of it that components still read from there. */
export default {
    computed: {
        appStore: () => useAppStore(),
        ...mapState(useAppStore, [...values]),
    },
    methods: mapActions(useAppStore, [...actions]),
};
