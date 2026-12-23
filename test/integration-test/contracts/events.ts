/**
 * The coverage list: every event a browser can send over `/ws`.
 *
 * `events.test.ts` compares it with the events that the server registers and the frontend sends, and
 * requires a behaviour test for each. Add an event here in the change that introduces it.
 */

const notLoggedIn = { ok: false, msg: "You are not logged in." };

type SessionEvent = {
    /** Arguments that would do something to the seeded rows, if the login check were missing. */
    args: Array<unknown>;
    /** The reply to a client that is not logged in. `null`: the event has no reply. */
    denied: unknown;
};

const maintenance = {
    id: 1,
    title: "Changed",
    description: "",
    active: true,
    strategy: "manual",
    intervalDay: 1,
    timezoneOption: "UTC",
    dateRange: [null, null],
    timeRange: [
        { hours: 10, minutes: 0 },
        { hours: 11, minutes: 0 },
    ],
    weekdays: [],
    daysOfMonth: [],
    durationMinutes: 60,
    cron: "0 10 * * *",
};

const monitor = {
    id: 1,
    name: "Changed",
    type: "manual",
    interval: 60,
    retryInterval: 60,
    maxretries: 0,
    maxredirects: 0,
    timeout: 5,
    responseMaxLength: 1024,
    accepted_statuscodes: ["200-299"],
    kafkaProducerBrokers: [],
    kafkaProducerSaslOptions: { mechanism: "None" },
    rabbitmqNodes: [],
    conditions: [],
    notificationIDList: {},
    parent: null,
};

/** Events that work only on a socket that is logged in. */
export const sessionEvents = {
    add: { args: [monitor], denied: notLoggedIn },
    addAPIKey: { args: [{ name: "Stolen", active: true, expires: null }], denied: notLoggedIn },
    addDockerHost: { args: [{ name: "Stolen", dockerType: "socket", dockerDaemon: "/x" }, null], denied: notLoggedIn },
    addMaintenance: { args: [maintenance, { monitors: [] }], denied: notLoggedIn },
    addMonitorMaintenance: { args: [1, []], denied: notLoggedIn },
    addMonitorTag: { args: [1, 1, "changed"], denied: notLoggedIn },
    addNotification: { args: [{ name: "Stolen", type: "webhook" }, null], denied: notLoggedIn },
    addProxy: { args: [{ protocol: "http", host: "proxy.test", port: 1, auth: false }, null], denied: notLoggedIn },
    addRemoteBrowser: { args: [{ name: "Stolen", url: "ws://browser.test" }, null], denied: notLoggedIn },
    addTag: { args: [{ name: "Stolen", color: "#000000" }], denied: notLoggedIn },
    changePassword: {
        args: [{ currentPassword: "contract-password-1", newPassword: "contract-password-2" }],
        denied: { ...notLoggedIn, msgi18n: false },
    },
    checkApprise: { args: [], denied: false },
    checkDomain: {
        args: [{ type: "http", url: "https://example.com" }],
        denied: { ...notLoggedIn, msgi18n: false, meta: {} },
    },
    clearEvents: { args: [1], denied: notLoggedIn },
    clearHeartbeats: { args: [1], denied: notLoggedIn },
    clearStatistics: { args: [], denied: notLoggedIn },
    cloudflared_join: { args: [], denied: null },
    cloudflared_leave: { args: [], denied: null },
    cloudflared_removeToken: { args: [], denied: null },
    cloudflared_start: { args: ["stolen-token"], denied: null },
    cloudflared_stop: { args: ["contract-password-1"], denied: notLoggedIn },
    deleteAPIKey: { args: [1], denied: notLoggedIn },
    deleteDockerHost: { args: [1], denied: notLoggedIn },
    deleteMaintenance: { args: [1], denied: notLoggedIn },
    deleteMonitor: { args: [1, false], denied: notLoggedIn },
    deleteMonitorTag: { args: [1, 1, "seeded"], denied: notLoggedIn },
    deleteNotification: { args: [1], denied: notLoggedIn },
    deleteProxy: { args: [1], denied: notLoggedIn },
    deleteRemoteBrowser: { args: [1], denied: notLoggedIn },
    deleteTag: { args: [1], denied: notLoggedIn },
    disable2FA: { args: ["contract-password-1"], denied: notLoggedIn },
    disableAPIKey: { args: [1], denied: notLoggedIn },
    disconnectOtherSocketClients: { args: [], denied: null },
    editMaintenance: { args: [maintenance, { monitors: [] }], denied: notLoggedIn },
    editMonitor: { args: [monitor], denied: notLoggedIn },
    editMonitorTag: { args: [1, 1, "changed"], denied: notLoggedIn },
    editTag: { args: [{ id: 1, name: "Changed", color: "#000000" }], denied: notLoggedIn },
    enableAPIKey: { args: [1], denied: notLoggedIn },
    getAPIKeyList: { args: [], denied: notLoggedIn },
    getDatabaseSize: { args: [], denied: notLoggedIn },
    getGameList: { args: [], denied: notLoggedIn },
    getMaintenance: { args: [1], denied: notLoggedIn },
    getMaintenanceList: { args: [], denied: notLoggedIn },
    getMonitor: { args: [1], denied: notLoggedIn },
    getMonitorBeats: { args: [1, 24], denied: notLoggedIn },
    getMonitorChartData: { args: [1, 24], denied: notLoggedIn },
    getMonitorList: { args: [], denied: notLoggedIn },
    getMonitorMaintenance: { args: [1], denied: notLoggedIn },
    getMonitorScreenshot: { args: [1], denied: { ok: false } },
    getPushExample: { args: ["php"], denied: notLoggedIn },
    getPushExampleList: { args: [], denied: notLoggedIn },
    getSettings: { args: [], denied: notLoggedIn },
    getTags: { args: [], denied: notLoggedIn },
    getWebpushVapidPublicKey: { args: [], denied: notLoggedIn },
    initServerTimezone: { args: ["Asia/Tokyo"], denied: null },
    monitorImportantHeartbeatListCount: { args: [1], denied: notLoggedIn },
    monitorImportantHeartbeatListPaged: { args: [1, 0, 10], denied: notLoggedIn },
    pauseMaintenance: { args: [1], denied: notLoggedIn },
    pauseMonitor: { args: [1], denied: notLoggedIn },
    prepare2FA: { args: ["contract-password-1"], denied: notLoggedIn },
    resumeMaintenance: { args: [1], denied: notLoggedIn },
    resumeMonitor: { args: [1], denied: notLoggedIn },
    save2FA: { args: ["contract-password-1"], denied: notLoggedIn },
    setSettings: { args: [{ keepDataPeriodDays: 1 }, ""], denied: notLoggedIn },
    shrinkDatabase: { args: [], denied: notLoggedIn },
    testChrome: { args: ["/no/such/chrome"], denied: notLoggedIn },
    testDockerHost: { args: [{ dockerType: "socket", dockerDaemon: "/x" }], denied: notLoggedIn },
    testNotification: { args: [{ name: "Stolen", type: "webhook" }], denied: notLoggedIn },
    testRemoteBrowser: { args: [{ url: "ws://browser.test" }], denied: notLoggedIn },
    twoFAStatus: { args: [], denied: notLoggedIn },
    verifyToken: { args: ["000000", "contract-password-1"], denied: notLoggedIn },
} satisfies Record<string, SessionEvent>;

/** Events that work without a login. */
export const openEvents = ["login", "loginByToken", "logout", "needSetup", "setup"] as const;

/** Events that the server sends to a browser. */
export const serverEvents = [
    "apiKeyList",
    "autoLogin",
    "avgPing",
    "certInfo",
    "cloudflared_errorMessage",
    "cloudflared_installed",
    "cloudflared_message",
    "cloudflared_running",
    "cloudflared_token",
    "deleteMonitorFromList",
    "dockerHostList",
    "domainInfo",
    "heartbeat",
    "heartbeatList",
    "info",
    "initServerTimezone",
    "loginRequired",
    "maintenanceList",
    "monitorList",
    "monitorTypeList",
    "notificationList",
    "proxyList",
    "refresh",
    "remoteBrowserList",
    "setup",
    "updateMonitorIntoList",
    "uptime",
] as const;
