import type { createEventEmitter } from "@/util/event-emitter";
import type {
    ApiKey,
    DockerHost,
    Heartbeat,
    Maintenance,
    Monitor,
    MonitorType,
    NotificationEntry,
    Proxy,
    RemoteBrowser,
    ServerInfo,
} from "@/wire/events";

/** The result of a certificate check, as far as the page of a monitor reads it itself. */
interface CertificateCheck {
    valid: boolean;
    hostnameMatchMonitorUrl?: boolean;
    certInfo?: { validTo: string; daysRemaining: number };
}

/** The part of the app store that messages from the server change. */
export interface AppState {
    /** Empty until the server sends it. */
    info: Partial<ServerInfo>;
    socket: {
        token: string | null;
        firstConnect: boolean;
        connected: boolean;
        connectCount: number;
        initedSocketIO: boolean;
    };
    /** `null` without a login. The token of a login can lack it. */
    username: string | null | undefined;
    allowLoginDialog: boolean;
    loggedIn: boolean;
    connectionLogins: number;
    monitorList: Record<string, Monitor>;
    monitorListReceived: boolean;
    monitorTypeList: Record<string, MonitorType>;
    maintenanceList: Record<string, Maintenance>;
    apiKeyList: Array<ApiKey>;
    heartbeatList: Record<string, Array<Heartbeat>>;
    avgPingList: Record<string, number | null>;
    uptimeList: Record<string, number>;
    tlsInfoList: Record<string, CertificateCheck>;
    domainInfoList: Record<string, { daysRemaining: number; expiresOn: string }>;
    notificationList: Array<NotificationEntry>;
    notificationListIsCurrent: boolean;
    seenNotificationIDs: Set<number>;
    dockerHostList: Array<DockerHost>;
    remoteBrowserList: Array<RemoteBrowser>;
    proxyList: Array<Proxy>;
    connectionErrorMsg: string;
    showReverseProxyGuide: boolean;
    cloudflared: {
        cloudflareTunnelToken: string | null;
        installed: boolean | null;
        running: boolean | null;
        message: string;
        errorMessage: string;
        currentPassword: string;
    };
    emitter: ReturnType<typeof createEventEmitter<{ newImportantHeartbeat: Heartbeat }>>;
}
