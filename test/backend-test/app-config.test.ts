import { describe, expect, test } from "bun:test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { defaultAppConfig } from "@/../test/app-config";
import type { Arguments } from "@/server/args";
import { AppConfig } from "@/server/services/app-config";
import type { AppConfigValues } from "@/server/services/app-config";
import { DataDirectory } from "@/server/services/data-directory";

const layerFrom = (args: Arguments, env: Record<string, string>) =>
    AppConfig.layerFromArgs(args).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));

const read = (args: Arguments = {}, env: Record<string, string> = {}) =>
    Effect.runPromise(AppConfig.useSync((config) => config).pipe(Effect.provide(layerFrom(args, env))));

const cases: Array<[string, Arguments, Record<string, string>, Partial<AppConfigValues>]> = [
    [
        "the value 1 as a container",
        {},
        { IGLO_MONITOR_IS_CONTAINER: "1" },
        { isContainer: true, hasContainerServices: true },
    ],
    [
        "another value as container services only",
        {},
        { IGLO_MONITOR_IS_CONTAINER: "true" },
        { hasContainerServices: true },
    ],
    ["the value 0 as no container", {}, { IGLO_MONITOR_IS_CONTAINER: "0" }, {}],
    ["the value false as no container", {}, { IGLO_MONITOR_IS_CONTAINER: "false" }, {}],
    [
        "the argument that allows every browser",
        { "allow-all-chrome-exec": true },
        {},
        { allowAnyChromeExecutable: true },
    ],
    [
        "the variable that allows every browser",
        {},
        { IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC: "1" },
        { allowAnyChromeExecutable: true },
    ],
    ["another value of that variable as off", {}, { IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC: "true" }, {}],
    ["a port that ends in letters", { port: "80x" }, {}, { port: 80 }],
    ["port 0, which lets the system choose", { port: "0" }, { PORT: "81" }, { port: 0 }],
    ["a port without a value as not set", { port: true }, { PORT: "81" }, { port: 81 }],
    ["DATA_DIR before the argument", { "data-dir": "a" }, { DATA_DIR: "b" }, { dataDir: "b" }],
    ["empty variables as not set", {}, { DATA_DIR: "", TZ: "", PATH: "", IGLO_MONITOR_IS_CONTAINER: "" }, {}],
    ["the search path", {}, { PATH: "/opt/a:/opt/b" }, { searchPath: "/opt/a:/opt/b" }],
    ["the timezone", {}, { TZ: "Europe/Warsaw" }, { timezone: "Europe/Warsaw" }],
];

const switches = [
    ["demo", "demoMode"],
    ["test", "testMode"],
    ["disable-frame-sameorigin", "disableFrameSameOrigin"],
    ["allow-all-chrome-exec", "allowAnyChromeExecutable"],
] as const;
const everyVariable = { IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN: "1", IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC: "1" };

describe.each(switches)("the switch --%s", (option, name) => {
    test.each([true, "true", "1", "yes"])("is on with %p", async (value) => {
        expect(await read({ [option]: value })).toEqual({ ...defaultAppConfig, [name]: true });
    });

    test.each(["false", "FALSE", "0", "no", "Off", " no ", " ", ""])("is off with %p", async (value) => {
        expect(await read({ [option]: value })).toEqual(defaultAppConfig);
    });

    test.each(["false", "0"])("is off with %p, whatever its variable says", async (value) => {
        expect(await read({ [option]: value }, everyVariable)).toHaveProperty(name, false);
    });
});

test.each([
    ["1", true],
    ["true", true],
    ["0", false],
    ["false", false],
    ["no", false],
    ["OFF ", false],
    ["", false],
])("IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN=%p", async (value, disableFrameSameOrigin) => {
    expect(await read({}, { IGLO_MONITOR_DISABLE_FRAME_SAMEORIGIN: value })).toEqual({
        ...defaultAppConfig,
        disableFrameSameOrigin,
    });
});

describe("AppConfig", () => {
    test("has defaults", async () => {
        expect(await read()).toEqual(defaultAppConfig);
    });

    test.each(cases)("reads %s", async (_name, args, env, expected) => {
        expect(await read(args, env)).toEqual({ ...defaultAppConfig, ...expected });
    });

    test("takes the TLS options from the argument, then its variable, then the generic one", async () => {
        const generic = { SSL_KEY: "generic", SSL_CERT: "generic", SSL_KEY_PASSPHRASE: "generic" };
        const own = { IGLO_MONITOR_SSL_CERT: "own", IGLO_MONITOR_SSL_KEY: "own" };
        const { tls } = await read({ "ssl-key": "" }, { ...generic, ...own });

        expect(tls).toMatchObject({ sslKey: "", sslCert: "own" });
        expect(Redacted.value(tls.sslKeyPassphrase)).toBe("generic");
    });

    test("does not print secrets", async () => {
        const config = await read({ "ssl-key-passphrase": "secret-one", "cloudflared-token": "secret-two" });

        expect(Bun.inspect(config) + JSON.stringify(config)).not.toMatch(/secret-(one|two)/);
    });
});

test.each(["host", "port", "ssl-key", "cloudflared-token"])("--%s without a value", async (name) => {
    const { hostname, port, tls, cloudflaredToken } = await read({ [name]: true }, { PORT: "81" });
    const values = {
        host: hostname,
        port,
        "ssl-key": tls.sslKey,
        "cloudflared-token": cloudflaredToken && Redacted.value(cloudflaredToken),
    };

    expect(values).toEqual({
        host: name === "host" ? "true" : undefined,
        port: 81,
        "ssl-key": name === "ssl-key" ? true : undefined,
        // The tunnel then keeps the token that is stored.
        "cloudflared-token": undefined,
    });
});

test("DataDirectory fails when --data-dir has no value", async () => {
    const result = await Effect.runPromise(
        DataDirectory.useSync(({ paths }) => paths).pipe(
            Effect.provide(DataDirectory.layer.pipe(Layer.provide(layerFrom({ "data-dir": true }, {})))),
            Effect.flip
        )
    );

    expect(result.message).toBe("--data-dir needs a value.");
});
