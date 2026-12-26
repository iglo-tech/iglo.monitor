import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type { BunRealtimeAdapter, Emitter, EventCheck } from "@/server/bun-websocket-server";
import type { createVersionChecker } from "@/server/check-version";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { logSettings } from "@/server/logger";
import { ApiKeyRepository } from "@/server/repositories/api-keys";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import { NotificationRepository } from "@/server/repositories/notifications";
import { ProxyRepository } from "@/server/repositories/proxies";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import { getRuntimeInfo } from "@/server/runtime";
import { logModule } from "@/server/services/logging";
import { Maintenances } from "@/server/services/maintenances";
import type { Settings } from "@/server/settings";
import { legacyRequest } from "@/server/socket-session";
import type { ServerEventName } from "@/wire/events";

type Clients = Pick<BunRealtimeAdapter, "to">;
/** Without an account there is nobody to send to. */
type UserID = number | null;

export type InfoServer = Pick<
    IgloMonitorServer,
    "config" | "getTimezone" | "getTimezoneOffset" | "isTimezoneFromEnvironment"
>;

/** What the settings and the "About" page show. */
export interface ServerInfo {
    readonly primaryBaseURL: unknown;
    readonly serverTimezone: string;
    readonly serverTimezoneOffset: string;
    readonly isServerTimezoneFromEnvironment: boolean;
    readonly version: string;
    readonly latestVersion: string | null;
    readonly isContainer: boolean;
    readonly dbType: "sqlite";
    readonly runtime: ReturnType<typeof getRuntimeInfo>;
}

interface MonitorType {
    readonly supportsConditions: boolean;
    readonly conditionVariables: ReadonlyArray<{
        readonly id: string;
        readonly operators: ReadonlyArray<{ readonly id: string; readonly caption: string }>;
    }>;
}

/** Reads a list and sends it to all clients of the account. In development, `TIMELOGGER=1` logs how long that takes. */
const sendList = <Name extends ServerEventName, A, E, R>(
    io: Clients,
    userID: UserID,
    event: EventCheck<Name, readonly [A]>,
    read: Effect.Effect<A, E, R>
) => {
    const send = Effect.flatMap(read, (list) =>
        Effect.sync(() => void io.to(userID).emit<Name, readonly [A]>(event, list))
    );
    return logSettings.printTimings
        ? Effect.flatMap(Effect.timed(send), ([duration]) =>
              Effect.logDebug(`Sent ${event}: ${Math.round(Duration.toMillis(duration))}ms`).pipe(
                  Effect.annotateLogs(logModule("client"))
              )
          )
        : send;
};

export const sendNotificationList = (io: Clients, userID: UserID) =>
    sendList(
        io,
        userID,
        "notificationList",
        NotificationRepository.use((notifications) => notifications.list(userID))
    );

export const sendProxyList = (io: Clients, userID: UserID) =>
    sendList(
        io,
        userID,
        "proxyList",
        ProxyRepository.use((proxies) => proxies.list(userID))
    );

export const sendAPIKeyList = (io: Clients, userID: UserID) =>
    sendList(
        io,
        userID,
        "apiKeyList",
        ApiKeyRepository.use((keys) => keys.list(userID))
    );

export const sendDockerHostList = (io: Clients, userID: UserID) =>
    sendList(
        io,
        userID,
        "dockerHostList",
        DockerHostRepository.use((hosts) => hosts.list(userID))
    );

export const sendRemoteBrowserList = (io: Clients, userID: UserID) =>
    sendList(
        io,
        userID,
        "remoteBrowserList",
        RemoteBrowserRepository.use((browsers) => browsers.list(userID))
    );

export const sendMaintenanceList = (io: Clients, userID: UserID) =>
    sendList(
        io,
        userID,
        "maintenanceList",
        Maintenances.use((maintenances) => maintenances.list(userID))
    );

/** Sends what the forms need to know about each type of monitor. */
export const sendMonitorTypeList = (io: Clients, userID: UserID, monitorTypes: Readonly<Record<string, MonitorType>>) =>
    Effect.sync(() => {
        const list = Object.entries(monitorTypes).map(
            ([type, { supportsConditions, conditionVariables }]) =>
                [
                    type,
                    {
                        supportsConditions,
                        conditionVariables: conditionVariables.map(({ id, operators }) => ({
                            id,
                            operators: operators.map((operator) => ({ id: operator.id, caption: operator.caption })),
                        })),
                    },
                ] as const
        );
        io.to(userID).emit("monitorTypeList", Object.fromEntries(list));
    });

/** Sends the version and the timezone of the server to one client, if it is still logged in. */
export const sendInfo = Effect.fnUntraced(function* (
    server: InfoServer,
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>,
    socket: Emitter & { readonly userID: UserID }
) {
    const info: ServerInfo = {
        primaryBaseURL: yield* legacyRequest(() => settings.get("primaryBaseURL")),
        serverTimezone: yield* legacyRequest<string>(() => server.getTimezone()),
        serverTimezoneOffset: yield* legacyRequest(() => server.getTimezoneOffset()),
        isServerTimezoneFromEnvironment: server.isTimezoneFromEnvironment(),
        version: versionChecker.version,
        latestVersion: versionChecker.latestVersion,
        isContainer: server.config.isContainer,
        dbType: "sqlite",
        runtime: getRuntimeInfo(),
    };
    if (socket.userID) {
        socket.emit("info", info);
    }
});
