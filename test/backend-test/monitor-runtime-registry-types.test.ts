import { noCertificates } from "@/../test/certificates";
import { defaultAppConfig, unusedDataPaths } from "@/../test/app-config";
import { describe, expect, test } from "bun:test";
import { MonitorRuntimeRegistry } from "@/server/monitor-runtime-registry";
import { makeRepositories } from "@/../test/repositories";
import { makeSettings } from "@/../test/settings";
import { SQLiteStore } from "@/server/sqlite-store";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";

const store = new SQLiteStore({ modelMapping: SQLITE_MODEL_MAPPING });
const server = {
    store,
    settings: makeSettings(store),
    config: defaultAppConfig,
    dataPaths: unusedDataPaths,
    getUserAgent: () => "registry types test",
    runtime: makeRepositories(store),
    certificates: noCertificates,
};

const checkOnly = { check: async () => {} };
const realBrowser = {
    check: async () => {},
    resetChrome: async () => {},
    resetRemoteBrowser: async () => {},
    testChrome: async () => "",
    testRemoteBrowser: async () => true,
};

describe("monitor runtime registry types", () => {
    test("a real-browser factory must provide the RealBrowserMonitor methods", async () => {
        // @ts-expect-error a custom real-browser factory that only implements check() is a type error
        new MonitorRuntimeRegistry(server, { "real-browser": { load: () => checkOnly } });

        const registry = new MonitorRuntimeRegistry(server, { "real-browser": { load: () => realBrowser } });
        const browser = await registry.get("real-browser");
        expect(browser).toBe(realBrowser);
    });
});
