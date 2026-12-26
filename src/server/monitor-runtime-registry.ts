"use strict";

import type { CheckedBeat } from "@/server/checked-beat";
import type { CheckedMonitor } from "@/server/monitor-check";
import type { SQLiteStore } from "@/server/sqlite-store";
import type { Settings } from "@/server/settings";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { AppConfigValues } from "@/server/services/app-config";
import type { DataPaths } from "@/server/services/data-directory";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import type { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { Sqlite } from "@/server/services/sqlite";
import { prepareCheck } from "@/server/monitor-types/check";
import type { PreparedCheck } from "@/server/monitor-types/check";
import { ConditionVariable } from "@/server/monitor-conditions/variables";
import { defaultStringOperators } from "@/server/monitor-conditions/operators";
import type { CertificateObserver } from "@/server/certificate-observer";

type MonitorRuntimeServer = {
    store: SQLiteStore;
    settings: Settings;
    config: Pick<AppConfigValues, "allowAnyChromeExecutable" | "hasContainerServices" | "searchPath">;
    dataPaths: Pick<DataPaths, "screenshotDir">;
    getUserAgent: () => string;
    certificates: CertificateObserver;
    runtime: ManagedRuntime.ManagedRuntime<HeartbeatRepository | Sqlite, unknown>;
};

type MonitorCheck = (
    monitor: CheckedMonitor,
    heartbeat: CheckedBeat,
    server: IgloMonitorServer,
    context: { store: SQLiteStore }
) => Promise<void>;

type LegacyContract = {
    check: MonitorCheck;
    allowCustomStatus?: boolean;
};

/** A type that is rewritten is run, one that is not is called through `fromLegacy`. */
type MonitorContract = LegacyContract | { run: PreparedCheck };

type RealBrowserMonitor = LegacyContract & {
    resetChrome: () => Promise<void>;
    resetRemoteBrowser: (remoteBrowserID: string | number, userID: string | number) => Promise<void>;
    testChrome: (executablePath: string) => Promise<string>;
    testRemoteBrowser: (remoteBrowserURL: string) => Promise<boolean>;
};

type MonitorDefinition = {
    supportsConditions?: boolean;
    conditionVariables?: ReadonlyArray<ConditionVariable>;
    allowCustomStatus?: boolean;
    load: (server: MonitorRuntimeServer) => MonitorContract | Promise<MonitorContract>;
};

type RealBrowserDefinition = MonitorDefinition & {
    load: (server: MonitorRuntimeServer) => RealBrowserMonitor | Promise<RealBrowserMonitor>;
};

type MonitorDefinitionMap = Record<string, MonitorDefinition> & {
    "real-browser"?: RealBrowserDefinition;
};

type MonitorTypeMetadata = {
    supportsConditions: boolean;
    conditionVariables: ReadonlyArray<ConditionVariable>;
    allowCustomStatus: boolean;
};

type MonitorTypeList = Record<string, MonitorTypeMetadata>;

const CORE_MONITOR_TYPES = ["http", "keyword", "json-query", "ping", "push", "docker", "radius", "kafka-producer"];

const optionalMonitorDefinitions = {
    "real-browser": {
        load: async (server: MonitorRuntimeServer) =>
            new (await import("@/server/monitor-types/real-browser-monitor-type")).RealBrowserMonitorType(
                server.store,
                server.settings,
                {
                    screenshotDir: server.dataPaths.screenshotDir,
                    allowAnyExecutable: server.config.allowAnyChromeExecutable,
                    installChromium: server.config.hasContainerServices,
                    searchPath: server.config.searchPath,
                }
            ),
    },
    "tailscale-ping": {
        load: async () => ({
            run: prepareCheck((await import("@/server/monitor-types/tailscale-ping")).tailscalePingCheck),
        }),
    },
    "websocket-upgrade": {
        load: async () => ({
            run: prepareCheck((await import("@/server/monitor-types/websocket-upgrade")).webSocketCheck),
        }),
    },
    dns: {
        supportsConditions: true,
        conditionVariables: [new ConditionVariable("record", defaultStringOperators)],
        load: async (server) => ({
            run: prepareCheck(
                await server.runtime.runPromise((await import("@/server/monitor-types/dns")).makeDnsCheck)
            ),
        }),
    },
    postgres: {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/postgres")).postgresCheck) }),
    },
    mqtt: {
        supportsConditions: true,
        conditionVariables: [
            new ConditionVariable("message", defaultStringOperators),
            new ConditionVariable("topic", defaultStringOperators),
        ],
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/mqtt")).mqttCheck) }),
    },
    smtp: {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/smtp")).smtpCheck) }),
    },
    group: {
        allowCustomStatus: true,
        load: async (server) => ({
            run: prepareCheck(
                await server.runtime.runPromise((await import("@/server/monitor-types/group")).makeGroupCheck)
            ),
        }),
    },
    snmp: {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/snmp")).snmpCheck) }),
    },
    "grpc-keyword": {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/grpc")).grpcKeywordCheck) }),
    },
    mongodb: {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/mongodb")).mongodbCheck) }),
    },
    rabbitmq: {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/rabbitmq")).rabbitMqCheck) }),
    },
    "sip-options": {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/sip-options")).sipCheck) }),
    },
    gamedig: {
        load: async () => new (await import("@/server/monitor-types/gamedig")).GameDigMonitorType(),
    },
    steam: {
        load: async (server) => {
            const { ping } = await import("@/server/ping");
            return new (await import("@/server/monitor-types/steam")).SteamMonitorType({
                settings: server.settings,
                ping: (...args: Parameters<typeof ping>) => server.runtime.runPromise(ping(...args)),
            });
        },
    },
    port: {
        load: async (server) => ({
            run: prepareCheck((await import("@/server/monitor-types/tcp")).makePortCheck(server.certificates)),
        }),
    },
    manual: {
        allowCustomStatus: true,
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/manual")).manualCheck) }),
    },
    globalping: {
        load: async (server) =>
            new (await import("@/server/monitor-types/globalping")).GlobalpingMonitorType(
                server.store,
                server.settings,
                server.getUserAgent()
            ),
    },
    redis: {
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/redis")).redisCheck) }),
    },
    "system-service": {
        load: async () => ({
            run: prepareCheck((await import("@/server/monitor-types/system-service")).systemServiceCheck),
        }),
    },
    sqlserver: {
        supportsConditions: true,
        conditionVariables: [new ConditionVariable("result", defaultStringOperators)],
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/mssql")).mssqlCheck) }),
    },
    mysql: {
        supportsConditions: true,
        conditionVariables: [new ConditionVariable("result", defaultStringOperators)],
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/mysql")).mysqlCheck) }),
    },
    oracledb: {
        supportsConditions: true,
        conditionVariables: [new ConditionVariable("result", defaultStringOperators)],
        load: async () => ({ run: prepareCheck((await import("@/server/monitor-types/oracledb")).oracledbCheck) }),
    },
} satisfies MonitorDefinitionMap;

const OPTIONAL_MONITOR_TYPES = Object.keys(optionalMonitorDefinitions);

function createMonitorTypeList(definitions: MonitorDefinitionMap = optionalMonitorDefinitions): MonitorTypeList {
    return Object.fromEntries(
        Object.entries(definitions).map(([name, definition]) => [
            name,
            {
                supportsConditions: Boolean(definition.supportsConditions),
                conditionVariables: definition.conditionVariables || [],
                allowCustomStatus: Boolean(definition.allowCustomStatus),
            },
        ])
    );
}

class MonitorRuntimeRegistry {
    server: MonitorRuntimeServer;
    definitions: MonitorDefinitionMap;
    monitorTypeList: MonitorTypeList;
    loaded: Map<string, MonitorContract>;
    loading: Map<string, Promise<MonitorContract>>;

    constructor(server: MonitorRuntimeServer, definitions: MonitorDefinitionMap = optionalMonitorDefinitions) {
        this.server = server;
        this.definitions = definitions;
        this.monitorTypeList = createMonitorTypeList(definitions);
        this.loaded = new Map();
        this.loading = new Map();
    }

    get(name: string): Promise<MonitorContract | null> {
        const definition = this.definitions[name];
        if (!definition) {
            return Promise.resolve(null);
        }

        const loaded = this.loaded.get(name);
        if (loaded) {
            return Promise.resolve(loaded);
        }

        let loading = this.loading.get(name);
        if (!loading) {
            loading = Promise.resolve()
                .then(() => definition.load(this.server))
                .then((instance) => {
                    if (!isLoadedMonitor(instance)) {
                        throw new Error(
                            `Invalid monitor type factory for "${name}": expected an object with check() or run()`
                        );
                    }
                    this.loaded.set(name, instance);
                    return instance;
                })
                .finally(() => this.loading.delete(name));
            this.loading.set(name, loading);
        }

        return loading;
    }

    getLoadedTypes(): string[] {
        return [...this.loaded.keys()];
    }

    getLoaded(name: string): MonitorContract | null {
        return this.loaded.get(name) || null;
    }
}

function isLoadedMonitor(value: unknown): value is MonitorContract {
    return (
        typeof value === "object" &&
        value !== null &&
        (typeof Reflect.get(value, "check") === "function" || typeof Reflect.get(value, "run") === "function")
    );
}

export type { MonitorContract };
export { CORE_MONITOR_TYPES, MonitorRuntimeRegistry, OPTIONAL_MONITOR_TYPES, createMonitorTypeList };
