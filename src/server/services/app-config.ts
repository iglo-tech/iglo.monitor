import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { Arguments } from "@/server/args";
import { logModule } from "@/server/services/logging";

const DEFAULT_PORT = 3001;

/** The text of an option, or true when it was given without a value. */
export type OptionValue = string | boolean | undefined;

export interface AppConfigValues {
    readonly hostname: string | undefined;
    readonly port: number;
    /** An empty argument is kept, so that the listener rejects it. An empty variable counts as not set. */
    readonly tls: {
        readonly sslKey: OptionValue;
        readonly sslCert: OptionValue;
        readonly sslKeyPassphrase: Redacted.Redacted<OptionValue>;
    };
    readonly dataDir: OptionValue;
    readonly demoMode: boolean;
    readonly testMode: boolean;
    readonly disableFrameSameOrigin: boolean;
    readonly cloudflaredToken: Redacted.Redacted<string> | undefined;
    readonly bypassWebSocketOriginCheck: boolean;
    readonly allowAnyChromeExecutable: boolean;
    /** `PATH`, where the server looks for a browser. */
    readonly searchPath: string;
    /** Only the value 1 is reported to clients as a container. */
    readonly isContainer: boolean;
    /** Any value but false, 0, no and off makes the server manage nscd and install Chromium. */
    readonly hasContainerServices: boolean;
    readonly warnAboutDebugInspector: boolean;
    readonly logResponseBodyMonitorID: string | undefined;
    readonly pretendUpdateExists: boolean;
    readonly timezone: string | undefined;
    /** Only for the messages of the notification providers. It can contain a password. */
    readonly notificationProxy: Redacted.Redacted<string> | undefined;
}

// An empty variable counts as not set.
const variable = (name: string) => Config.map(Config.option(Config.String(name)), Option.getOrUndefined);

const variables = Config.all({
    notification_proxy: variable("notification_proxy"),
    NOTIFICATION_PROXY: variable("NOTIFICATION_PROXY"),
    HOST: variable("HOST"),
    PORT: variable("PORT"),
    TZ: variable("TZ"),
    PATH: variable("PATH"),
    DATA_DIR: variable("DATA_DIR"),
    SSL_KEY: variable("SSL_KEY"),
    SSL_CERT: variable("SSL_CERT"),
    SSL_KEY_PASSPHRASE: variable("SSL_KEY_PASSPHRASE"),
    TEST_CHECK_VERSION: variable("TEST_CHECK_VERSION"),
    IGLO_MONITOR_HOST: variable("IGLO_MONITOR_HOST"),
    IGLO_MONITOR_PORT: variable("IGLO_MONITOR_PORT"),
    IGLO_MONITOR_SSL_KEY: variable("IGLO_MONITOR_SSL_KEY"),
    IGLO_MONITOR_SSL_CERT: variable("IGLO_MONITOR_SSL_CERT"),
    IGLO_MONITOR_SSL_KEY_PASSPHRASE: variable("IGLO_MONITOR_SSL_KEY_PASSPHRASE"),
    IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN: variable("IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN"),
    IGLO_MONITOR_CLOUDFLARED_TOKEN: variable("IGLO_MONITOR_CLOUDFLARED_TOKEN"),
    IGLO_MONITOR_WS_ORIGIN_CHECK: variable("IGLO_MONITOR_WS_ORIGIN_CHECK"),
    IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC: variable("IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC"),
    IGLO_MONITOR_IS_CONTAINER: variable("IGLO_MONITOR_IS_CONTAINER"),
    IGLO_MONITOR_DEBUG_INSPECTOR: variable("IGLO_MONITOR_DEBUG_INSPECTOR"),
    IGLO_MONITOR_LOG_RESPONSE_BODY_MONITOR_ID: variable("IGLO_MONITOR_LOG_RESPONSE_BODY_MONITOR_ID"),
});

function readPort(candidates: ReadonlyArray<OptionValue>) {
    const ports = candidates.map((candidate) => Number.parseInt(String(candidate)));
    return ports.find((port) => !Number.isNaN(port)) ?? DEFAULT_PORT;
}

const isSwitchedOn = (value: OptionValue) => Boolean(value) && !/^\s*(false|0|no|off)?\s*$/i.test(String(value));

/** The command line and the environment, read once when the server starts. An argument wins over a variable. */
export class AppConfig extends Context.Service<AppConfig, AppConfigValues>()("iglo.monitor/services/AppConfig") {
    static readonly layerFromArgs = (args: Arguments) =>
        Layer.effect(
            AppConfig,
            Effect.gen(function* () {
                const env = yield* variables;
                // FreeBSD sets HOST itself.
                const systemHost = process.platform === "freebsd" ? undefined : env.HOST;
                const hostname = args.host || env.IGLO_MONITOR_HOST || systemHost;
                const notificationProxy = env.notification_proxy ?? env.NOTIFICATION_PROXY;
                const sentToken = args["cloudflared-token"];
                if (sentToken === true) {
                    yield* Effect.logWarning("--cloudflared-token has no value, so it is ignored.").pipe(
                        Effect.annotateLogs(logModule("cloudflare"))
                    );
                }
                const cloudflaredToken =
                    typeof sentToken === "string" && sentToken !== "" ? sentToken : env.IGLO_MONITOR_CLOUDFLARED_TOKEN;

                return {
                    hostname: hostname === undefined ? undefined : String(hostname),
                    port: readPort([args.port, env.IGLO_MONITOR_PORT, env.PORT]),
                    tls: {
                        sslKey: args["ssl-key"] ?? env.IGLO_MONITOR_SSL_KEY ?? env.SSL_KEY,
                        sslCert: args["ssl-cert"] ?? env.IGLO_MONITOR_SSL_CERT ?? env.SSL_CERT,
                        sslKeyPassphrase: Redacted.make(
                            args["ssl-key-passphrase"] ?? env.IGLO_MONITOR_SSL_KEY_PASSPHRASE ?? env.SSL_KEY_PASSPHRASE
                        ),
                    },
                    dataDir: env.DATA_DIR ?? (args["data-dir"] || undefined),
                    demoMode: isSwitchedOn(args.demo),
                    testMode: isSwitchedOn(args.test),
                    disableFrameSameOrigin: isSwitchedOn(
                        args["disable-frame-sameorigin"] || env.IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN
                    ),
                    cloudflaredToken: cloudflaredToken ? Redacted.make(cloudflaredToken) : undefined,
                    bypassWebSocketOriginCheck: env.IGLO_MONITOR_WS_ORIGIN_CHECK === "bypass",
                    allowAnyChromeExecutable: isSwitchedOn(
                        args["allow-all-chrome-exec"] || env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC === "1"
                    ),
                    searchPath: env.PATH ?? "",
                    isContainer: env.IGLO_MONITOR_IS_CONTAINER === "1",
                    hasContainerServices: isSwitchedOn(env.IGLO_MONITOR_IS_CONTAINER),
                    warnAboutDebugInspector: env.IGLO_MONITOR_DEBUG_INSPECTOR === "1",
                    logResponseBodyMonitorID: env.IGLO_MONITOR_LOG_RESPONSE_BODY_MONITOR_ID,
                    pretendUpdateExists: env.TEST_CHECK_VERSION === "1",
                    timezone: env.TZ,
                    notificationProxy: notificationProxy === undefined ? undefined : Redacted.make(notificationProxy),
                };
            }).pipe(Effect.orDie)
        );
}
