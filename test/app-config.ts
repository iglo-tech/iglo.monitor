import * as Redacted from "effect/Redacted";
import type { AppConfigValues, OptionValue } from "@/server/services/app-config";
import { dataPathsIn } from "@/server/services/data-directory";

/** The configuration of a server without arguments and variables, for tests that build one in their own process. */
export const defaultAppConfig: AppConfigValues = {
    hostname: undefined,
    port: 3001,
    tls: { sslKey: undefined, sslCert: undefined, sslKeyPassphrase: Redacted.make<OptionValue>(undefined) },
    dataDir: undefined,
    demoMode: false,
    testMode: false,
    disableFrameSameOrigin: false,
    cloudflaredToken: undefined,
    bypassWebSocketOriginCheck: false,
    allowAnyChromeExecutable: false,
    searchPath: "",
    isContainer: false,
    hasContainerServices: false,
    warnAboutDebugInspector: false,
    logResponseBodyMonitorID: undefined,
    pretendUpdateExists: false,
    timezone: undefined,
    notificationProxy: undefined,
};

/** For servers whose test does not touch the data directory. Writing below a file fails. */
export const unusedDataPaths = dataPathsIn("/dev/null/unused");
