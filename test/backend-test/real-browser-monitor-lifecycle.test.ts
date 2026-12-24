// @ts-nocheck

import { afterEach, beforeAll, beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { describeConnectionError, secretsOfMonitor } from "@/server/connection-error";
import { RemoteBrowser } from "@/server/remote-browser";
import { SQLITE_MODEL_MAPPING } from "@/server/sqlite-model-mapping";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const chromium = {
    connect: mock(() => undefined),
    launch: mock(() => undefined),
};
let configuredExecutable = "#playwright_chromium";

mock.module("playwright-core", () => ({ chromium }));

let Monitor;
let Database;
let StoreClass;
let store;
let RealBrowserMonitorType;
let MonitorRuntimeRegistry;
let browserRuntime;

beforeAll(async () => {
    ({ SQLiteStore: StoreClass } = await import("@/server/sqlite-store"));
    Database = (await import("@/server/database")).default;
    Database.screenshotDir = os.tmpdir();
    Monitor = (await import("@/server/model/monitor")).default;
    ({ MonitorRuntimeRegistry } = await import("@/server/monitor-runtime-registry"));
    ({ RealBrowserMonitorType } = await import("@/server/monitor-types/real-browser-monitor-type"));
});

let settings;

beforeEach(() => {
    store = new StoreClass({ modelMapping: SQLITE_MODEL_MAPPING });
    settings = { get: async () => configuredExecutable };
    browserRuntime = new RealBrowserMonitorType(store, settings);
});

function runtimeType() {
    return browserRuntime;
}

const resetChrome = (...args) => browserRuntime.resetChrome(...args);
const resetRemoteBrowser = (...args) => browserRuntime.resetRemoteBrowser(...args);
const testChrome = (...args) => browserRuntime.testChrome(...args);
const testRemoteBrowser = (...args) => browserRuntime.testRemoteBrowser(...args);

afterEach(async () => {
    jest.useRealTimers();
    await resetChrome();
    configuredExecutable = "#playwright_chromium";
    chromium.connect.mockReset();
    chromium.launch.mockReset();
    await store.close();
});

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, reject, resolve };
}

async function settleWithin(promise, timeoutMs) {
    let timer;
    try {
        return await Promise.race([
            promise.then(() => true),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function waitForCondition(condition: () => boolean, description: string) {
    const deadline = performance.now() + 2_000;
    while (!condition()) {
        if (performance.now() >= deadline) {
            throw new Error(`Timed out waiting for ${description}`);
        }
        await Bun.sleep(5);
    }
}

function descendantWasReparented(pid: number, originalParent: number) {
    const result = Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(pid)], { stderr: "inherit" });
    const parent = Number(result.stdout.toString().trim());
    return result.exitCode === 0 && parent > 0 && parent !== originalParent;
}

function monitor(timeout = 30) {
    const monitor = new Monitor();
    Object.assign(monitor, {
        id: 1,
        interval: 1,
        timeout,
        url: "https://example.test",
        screenshot_delay: 0,
    });
    return monitor;
}

/**
 * Moves the fake clock past the deadline of `monitor(0.1)` once the checks have reached the operation that hangs.
 * On the real clock, a busy machine passes the deadline before the browser has launched.
 */
async function passDeadline(checks, reached) {
    await Promise.race([
        reached,
        ...checks.map(async (check) => {
            throw new Error("The check ended before it reached the operation that hangs", { cause: await check });
        }),
    ]);
    jest.advanceTimersByTime(100);
}

function successfulPage() {
    return {
        setDefaultTimeout: mock(() => undefined),
        goto: mock(async () => ({
            status: () => 200,
            request: () => ({ timing: () => ({ responseEnd: 12 }) }),
        })),
        screenshot: mock(async () => undefined),
    };
}

function useBrowser(browser) {
    chromium.launch.mockResolvedValue(browser);
}

function capturedProcess(pid = 43210) {
    return Object.assign(new EventEmitter(), {
        pid,
        exitCode: null,
        signalCode: null,
        kill: mock(() => true),
    });
}

async function launchWithCapturedProcess(process, browser = successfulBrowser()) {
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = mock(() => process);
    chromium.launch.mockImplementation(async () => {
        childProcess.spawn("chromium", ["--remote-debugging-pipe"], {
            detached: globalThis.process.platform !== "win32",
        });
        return browser;
    });
    try {
        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
    } finally {
        childProcess.spawn = originalSpawn;
    }
}

function successfulContext(overrides = {}) {
    return {
        newPage: mock(async () => successfulPage()),
        close: mock(async () => undefined),
        ...overrides,
    };
}

function successfulBrowser(overrides = {}) {
    return {
        isConnected: () => true,
        newContext: mock(async () => successfulContext()),
        close: mock(async () => undefined),
        ...overrides,
    };
}

describe("Chromium executable", () => {
    const originalPath = process.env.PATH;
    const originalContainer = process.env.IGLO_MONITOR_IS_CONTAINER;
    let directory;
    let executable;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-chromium-"));
        executable = path.join(directory, "chromium");
        fs.writeFileSync(executable, "#!/bin/sh\n", { mode: 0o755 });
        process.env.PATH = directory;
        // In a container the server installs Chromium instead of searching for it.
        delete process.env.IGLO_MONITOR_IS_CONTAINER;
        chromium.launch.mockRejectedValue(new Error("not launched"));
    });

    afterEach(() => {
        process.env.PATH = originalPath;
        if (originalContainer !== undefined) {
            process.env.IGLO_MONITOR_IS_CONTAINER = originalContainer;
        }
        fs.rmSync(directory, { recursive: true, force: true });
    });

    test.skipIf(process.platform !== "linux").each([
        ["found on PATH", ""],
        ["named in the settings", "chromium"],
    ])("launches a browser %s by the path of its file", async (_case, setting) => {
        await expect(testChrome(setting)).rejects.toThrow("not launched");
        expect(chromium.launch.mock.calls[0][0].executablePath).toBe(executable);
    });

    test.skipIf(process.platform !== "linux")("says that Chromium is missing for a name not on PATH", async () => {
        await expect(testChrome("google-chrome")).rejects.toThrow("Chromium not found");
        expect(chromium.launch).not.toHaveBeenCalled();
    });

    test.skipIf(process.platform !== "linux")("a check says that too, whatever the settings contain", async () => {
        configuredExecutable = "google-chrome";
        const checked = Object.assign(monitor(), { basic_auth_pass: "Chromium not found" });
        const failure = await runtimeType()
            .check(checked, {}, { jwtSecret: "test" })
            .catch((error) => error);
        expect(describeConnectionError(failure, secretsOfMonitor(checked))).toBe(
            "Chromium not found, please specify Chromium executable path in the settings page."
        );
    });
});

describe("real-browser monitor lifecycle", () => {
    test("two server registries do not share a remote browser owner", async () => {
        const secondStore = new StoreClass({ modelMapping: SQLITE_MODEL_MAPPING });
        const firstBrowser = successfulBrowser();
        const secondBrowser = successfulBrowser();
        const remote = spyOn(RemoteBrowser, "get").mockResolvedValue({
            id: 7,
            name: "test remote",
            url: "ws://remote.test/browser",
        });
        chromium.connect.mockResolvedValueOnce(firstBrowser).mockResolvedValueOnce(secondBrowser);
        const firstServer = { store, settings };
        const secondServer = { store: secondStore, settings };
        const firstRegistry = new MonitorRuntimeRegistry(firstServer);
        const secondRegistry = new MonitorRuntimeRegistry(secondServer);
        const instance = monitor();
        Object.assign(instance, { remote_browser: 7, user_id: 11 });
        const firstType = await firstRegistry.get("real-browser");
        const secondType = await secondRegistry.get("real-browser");
        try {
            await firstType.check(instance, {}, { jwtSecret: "first" });
            await secondType.check(instance, {}, { jwtSecret: "second" });

            expect(firstType).not.toBe(secondType);
            expect(chromium.connect).toHaveBeenCalledTimes(2);
            expect(firstBrowser.newContext).toHaveBeenCalledTimes(1);
            expect(secondBrowser.newContext).toHaveBeenCalledTimes(1);

            await firstType.resetRemoteBrowser(7, 11);
            expect(firstBrowser.close).toHaveBeenCalledTimes(1);
            expect(secondBrowser.close).not.toHaveBeenCalled();

            chromium.connect.mockRejectedValueOnce(new Error("first runtime connection failed"));
            await expect(firstType.check(instance, {}, { jwtSecret: "first" })).rejects.toThrow(
                "first runtime connection failed"
            );
            expect(secondBrowser.close).not.toHaveBeenCalled();

            const retryBrowser = successfulBrowser();
            chromium.connect.mockResolvedValueOnce(retryBrowser);
            await firstType.check(instance, {}, { jwtSecret: "first" });
            await secondType.check(instance, {}, { jwtSecret: "second" });
            expect(chromium.connect).toHaveBeenCalledTimes(4);

            await firstType.resetChrome();
            expect(retryBrowser.close).toHaveBeenCalledTimes(1);
            expect(secondBrowser.close).not.toHaveBeenCalled();
        } finally {
            await Promise.all([firstType.resetChrome(), secondType.resetChrome()]);
            expect(secondBrowser.close).toHaveBeenCalledTimes(1);
            remote.mockRestore();
            await secondStore.close();
        }
    });

    test("a changed local executable cannot reuse the browser launched for the old setting", async () => {
        const originalAllowAll = process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC;
        process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC = "1";
        const firstBrowser = successfulBrowser();
        const secondBrowser = successfulBrowser();
        chromium.launch.mockResolvedValueOnce(firstBrowser).mockResolvedValueOnce(secondBrowser);
        configuredExecutable = "/first/chromium";
        try {
            await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
            configuredExecutable = "/second/chromium";
            await runtimeType().check(monitor(), {}, { jwtSecret: "test" });

            expect(chromium.launch).toHaveBeenCalledTimes(2);
            expect(chromium.launch.mock.calls.map(([options]) => options.executablePath)).toEqual([
                "/first/chromium",
                "/second/chromium",
            ]);
            expect(firstBrowser.close).toHaveBeenCalledTimes(1);
        } finally {
            if (originalAllowAll === undefined) {
                delete process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC;
            } else {
                process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC = originalAllowAll;
            }
        }
    });

    test("resetChrome invalidates an idle successful owner before a replacement starts", async () => {
        const firstBrowser = successfulBrowser();
        const secondBrowser = successfulBrowser();
        chromium.launch.mockResolvedValueOnce(firstBrowser).mockResolvedValueOnce(secondBrowser);

        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
        await Promise.all([resetChrome(), resetChrome()]);
        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });

        expect(firstBrowser.close).toHaveBeenCalledTimes(1);
        expect(secondBrowser.close).not.toHaveBeenCalled();
        expect(chromium.launch).toHaveBeenCalledTimes(2);
    });

    test("an unchanged local executable keeps reusing one healthy browser", async () => {
        const browser = successfulBrowser();
        useBrowser(browser);

        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });

        expect(chromium.launch).toHaveBeenCalledTimes(1);
        expect(browser.close).not.toHaveBeenCalled();
    });

    test("resetChrome waits for a pending local launch to retire before returning", async () => {
        const launch = deferred();
        const lateBrowser = successfulBrowser();
        chromium.launch.mockReturnValue(launch.promise);
        const check = runtimeType()
            .check(monitor(), {}, { jwtSecret: "test" })
            .catch((error) => error);
        await waitForCondition(() => chromium.launch.mock.calls.length >= 1, "calls to chromium.launch");

        const resetting = resetChrome();
        const resetReturnedBeforeRetirement = await settleWithin(resetting, 25);
        launch.resolve(lateBrowser);
        await resetting;

        expect(resetReturnedBeforeRetirement).toBe(false);
        expect(await settleWithin(check, 100)).toBe(true);
        expect(await check).toBeInstanceOf(Error);
        expect(lateBrowser.close).toHaveBeenCalledTimes(1);
    });

    test.skipIf(process.platform === "win32")(
        "resetChrome never signals a reused process group after its captured leader exits",
        async () => {
            const browserProcess = capturedProcess();
            await launchWithCapturedProcess(browserProcess);
            browserProcess.exitCode = 0;
            browserProcess.emit("exit", 0, null);
            browserProcess.emit("close", 0, null);
            const kill = spyOn(process, "kill").mockReturnValue(true);
            try {
                await resetChrome();
                expect(kill).not.toHaveBeenCalled();
            } finally {
                kill.mockRestore();
            }
        }
    );

    test.skipIf(process.platform === "win32")(
        "resetChrome rechecks captured process identity before escalating from TERM to KILL",
        async () => {
            const browserProcess = capturedProcess();
            const commands = [];
            browserProcess.stdio = Array(6);
            browserProcess.stdio[5] = {
                writable: true,
                destroyed: false,
                writableEnded: false,
                on: () => {},
                write(command, callback) {
                    commands.push(command);
                    if (command === "TERM\n") {
                        browserProcess.exitCode = 0;
                        browserProcess.emit("exit", 0, null);
                        browserProcess.emit("close", 0, null);
                    }
                    callback();
                },
            };
            await launchWithCapturedProcess(browserProcess);
            const kill = spyOn(process, "kill").mockReturnValue(true);
            try {
                await resetChrome();
                expect(commands).toEqual(["TERM\n"]);
                expect(kill).not.toHaveBeenCalled();
            } finally {
                kill.mockRestore();
            }
        }
    );

    test.skipIf(process.platform === "win32")(
        "a captured browser keeps an owned group leader until orphan descendants retire",
        async () => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-browser-owner-"));
            const pidFile = path.join(directory, "descendant.pid");
            let launched;
            chromium.launch.mockImplementation(async () => {
                launched = childProcess.spawn(
                    "/bin/sh",
                    [
                        "-c",
                        'sleep 300 & printf "%s %s\\n" "$$" "$!" > "$1.tmp" && mv "$1.tmp" "$1"',
                        "iglo-monitor-browser-fixture",
                        pidFile,
                        "--remote-debugging-pipe",
                    ],
                    { detached: true, stdio: "ignore" }
                );
                return successfulBrowser();
            });
            try {
                await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
                await waitForCondition(() => fs.existsSync(pidFile), "browser fixture PIDs");
                const [browserPID, descendantPID] = fs.readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
                await waitForCondition(
                    () => descendantWasReparented(descendantPID, browserPID),
                    "browser fixture descendant to become orphaned"
                );

                expect(launched.exitCode).toBeNull();
                expect(() => process.kill(descendantPID, 0)).not.toThrow();
                await resetChrome();
                expect(() => process.kill(descendantPID, 0)).toThrow();
            } finally {
                await resetChrome().catch(() => {});
                if (fs.existsSync(pidFile)) {
                    try {
                        const descendantPID = Number(fs.readFileSync(pidFile, "utf8").trim().split(" ")[1]);
                        process.kill(descendantPID, "SIGKILL");
                    } catch {}
                }
                fs.rmSync(directory, { recursive: true, force: true });
            }
        }
    );

    test.skipIf(process.platform === "win32")(
        "concurrent resets send one TERM and one KILL through the owned control channel",
        async () => {
            const browserProcess = capturedProcess();
            const commands = [];
            browserProcess.stdio = Array(6);
            browserProcess.stdio[5] = {
                writable: true,
                destroyed: false,
                writableEnded: false,
                on: () => {},
                write(command, callback) {
                    commands.push(command);
                    if (command === "KILL\n") {
                        browserProcess.signalCode = "SIGKILL";
                        browserProcess.emit("exit", null, "SIGKILL");
                        browserProcess.emit("close", null, "SIGKILL");
                    }
                    callback();
                },
            };
            await launchWithCapturedProcess(browserProcess);
            const kill = spyOn(process, "kill").mockReturnValue(true);
            try {
                await Promise.all(Array.from({ length: 100 }, () => resetChrome()));
                expect(commands).toEqual(["TERM\n", "KILL\n"]);
                expect(kill).not.toHaveBeenCalled();
            } finally {
                kill.mockRestore();
            }
        }
    );

    test.skipIf(process.platform === "win32")(
        "a lost control channel fails closed without falling back to a numeric PID",
        async () => {
            const browserProcess = capturedProcess();
            browserProcess.stdio = Array(6);
            browserProcess.stdio[5] = {
                writable: true,
                destroyed: false,
                writableEnded: false,
                on: () => {},
                write: (_command, callback) => callback(new Error("EPIPE")),
            };
            await launchWithCapturedProcess(browserProcess);
            const kill = spyOn(process, "kill").mockReturnValue(true);
            try {
                const result = await resetChrome().catch((error) => error);
                expect(result).toBeInstanceOf(Error);
                expect(result.message).toContain("has no owned control channel");
                expect(kill).not.toHaveBeenCalled();
            } finally {
                kill.mockRestore();
            }
        }
    );

    test("two resets retire one pending local acquisition shared by one hundred checks", async () => {
        const launch = deferred();
        const lateBrowser = successfulBrowser();
        chromium.launch.mockReturnValue(launch.promise);
        const checks = Array.from({ length: 100 }, (_, index) => {
            const instance = monitor();
            instance.id = index + 1;
            return runtimeType()
                .check(instance, {}, { jwtSecret: "test" })
                .catch((error) => error);
        });
        await waitForCondition(() => chromium.launch.mock.calls.length >= 1, "calls to chromium.launch");

        const resets = Promise.all([resetChrome(), resetChrome()]);
        const resetReturnedBeforeRetirement = await settleWithin(resets, 25);
        launch.resolve(lateBrowser);
        await resets;
        const results = await Promise.all(checks);

        expect(resetReturnedBeforeRetirement).toBe(false);
        expect(chromium.launch).toHaveBeenCalledTimes(1);
        expect(results.every((result) => result instanceof Error)).toBe(true);
        expect(lateBrowser.close).toHaveBeenCalledTimes(1);
    });

    test("a pending local configuration retires before its replacement launches", async () => {
        const originalAllowAll = process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC;
        process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC = "1";
        const firstLaunch = deferred();
        const firstBrowser = successfulBrowser();
        const replacement = successfulBrowser();
        chromium.launch.mockReturnValueOnce(firstLaunch.promise).mockResolvedValueOnce(replacement);
        configuredExecutable = "/first/chromium";
        try {
            const first = runtimeType()
                .check(monitor(), {}, { jwtSecret: "test" })
                .catch((error) => error);
            await waitForCondition(() => chromium.launch.mock.calls.length >= 1, "calls to chromium.launch");
            const [owner] = runtimeType().browserOwners.values();
            configuredExecutable = "/second/chromium";
            const second = runtimeType().check(monitor(), {}, { jwtSecret: "test" });
            await waitForCondition(() => owner.abortController.signal.aborted, "old browser owner to be cancelled");
            const launchesBeforeRetirement = chromium.launch.mock.calls.length;
            firstLaunch.resolve(firstBrowser);

            expect(await first).toBeInstanceOf(Error);
            await second;
            expect(launchesBeforeRetirement).toBe(1);
            expect(chromium.launch).toHaveBeenCalledTimes(2);
            expect(firstBrowser.close).toHaveBeenCalledTimes(1);
            expect(replacement.close).not.toHaveBeenCalled();
        } finally {
            if (originalAllowAll === undefined) {
                delete process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC;
            } else {
                process.env.IGLO_MONITOR_ALLOW_ALL_CHROME_EXEC = originalAllowAll;
            }
        }
    });

    test("resetChrome cancels an active context without closing a replacement owner", async () => {
        const firstContext = deferred();
        const firstBrowser = successfulBrowser({ newContext: mock(() => firstContext.promise) });
        firstBrowser.close.mockImplementation(async () => firstContext.reject(new Error("browser closed")));
        const replacement = successfulBrowser();
        chromium.launch.mockResolvedValueOnce(firstBrowser).mockResolvedValueOnce(replacement);
        const firstCheck = runtimeType()
            .check(monitor(), {}, { jwtSecret: "test" })
            .catch((error) => error);
        await waitForCondition(
            () => firstBrowser.newContext.mock.calls.length >= 1,
            "calls to firstBrowser.newContext"
        );

        const resetting = resetChrome();
        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
        await resetting;

        expect(await firstCheck).toBeInstanceOf(Error);
        expect(firstBrowser.close).toHaveBeenCalledTimes(1);
        expect(replacement.close).not.toHaveBeenCalled();
        expect(chromium.launch).toHaveBeenCalledTimes(2);
    });

    test.each(["newContext", "newPage", "goto", "screenshot", "close"])(
        "resetChrome cancels an active %s phase",
        async (phase) => {
            const hung = deferred();
            const page = successfulPage();
            const context = successfulContext();
            const browser = successfulBrowser({ newContext: mock(async () => context) });
            if (phase === "newContext") {
                browser.newContext.mockReturnValue(hung.promise);
            } else if (phase === "newPage") {
                context.newPage.mockReturnValue(hung.promise);
            } else if (phase === "close") {
                context.close.mockReturnValue(hung.promise);
            } else {
                page[phase].mockReturnValue(hung.promise);
                context.newPage.mockResolvedValue(page);
            }
            useBrowser(browser);
            const heartbeat = {};
            const check = runtimeType()
                .check(monitor(), heartbeat, { jwtSecret: "test" })
                .catch((error) => error);
            const activeCall =
                phase === "newContext"
                    ? browser.newContext
                    : phase === "newPage"
                      ? context.newPage
                      : phase === "close"
                        ? context.close
                        : page[phase];
            await waitForCondition(() => activeCall.mock.calls.length >= 1, "calls to activeCall");

            await resetChrome();

            expect(await settleWithin(check, 100)).toBe(true);
            expect(await check).toBeInstanceOf(Error);
            expect(browser.close).toHaveBeenCalledTimes(1);
            expect(heartbeat.status).toBeUndefined();
        }
    );

    test("a changed remote URL retires only the previous connection owner", async () => {
        let remoteURL = "ws://first.remote.test/browser";
        const remote = spyOn(RemoteBrowser, "get").mockImplementation(async (_store, id, _userID) => ({
            id,
            name: "test remote",
            url: remoteURL,
        }));
        const firstBrowser = successfulBrowser();
        const secondBrowser = successfulBrowser();
        chromium.connect.mockResolvedValueOnce(firstBrowser).mockResolvedValueOnce(secondBrowser);
        const instance = monitor();
        Object.assign(instance, { remote_browser: 7, user_id: 11 });
        try {
            await runtimeType().check(instance, {}, { jwtSecret: "test" });
            remoteURL = "ws://second.remote.test/browser";
            await runtimeType().check(instance, {}, { jwtSecret: "test" });

            expect(chromium.connect).toHaveBeenCalledTimes(2);
            expect(remote).toHaveBeenCalledWith(store, 7, 11);
            expect(firstBrowser.close).toHaveBeenCalledTimes(1);
            expect(secondBrowser.close).not.toHaveBeenCalled();
        } finally {
            remote.mockRestore();
        }
    });

    test("resetChrome waits for a pending remote connection to retire before returning", async () => {
        const remote = spyOn(RemoteBrowser, "get").mockResolvedValue({
            id: 7,
            name: "test remote",
            url: "ws://remote.test/browser",
        });
        const connection = deferred();
        const lateBrowser = successfulBrowser();
        chromium.connect.mockReturnValue(connection.promise);
        const instance = monitor();
        Object.assign(instance, { remote_browser: 7, user_id: 11 });
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        try {
            await waitForCondition(() => chromium.connect.mock.calls.length >= 1, "calls to chromium.connect");
            const resetting = resetChrome();
            const resetReturnedBeforeRetirement = await settleWithin(resetting, 25);
            connection.resolve(lateBrowser);
            await resetting;

            expect(resetReturnedBeforeRetirement).toBe(false);
            expect(await settleWithin(check, 100)).toBe(true);
            expect(await check).toBeInstanceOf(Error);
            expect(remote).toHaveBeenCalledWith(store, 7, 11);
            expect(lateBrowser.close).toHaveBeenCalledTimes(1);
        } finally {
            remote.mockRestore();
        }
    });

    test("one reset retires one hundred pending remote acquisitions before returning", async () => {
        const connections = Array.from({ length: 100 }, () => deferred());
        const browsers = Array.from({ length: 100 }, () => successfulBrowser());
        const remote = spyOn(RemoteBrowser, "get").mockImplementation(async (_store, id, _userID) => ({
            id,
            name: `remote ${id}`,
            url: `ws://remote-${id}.test/browser`,
        }));
        chromium.connect.mockImplementation((url) => connections[Number(url.match(/remote-(\d+)/)?.[1]) - 1].promise);
        try {
            const checks = browsers.map((_, index) => {
                const instance = monitor();
                Object.assign(instance, { id: index + 1, remote_browser: index + 1, user_id: 11 });
                return runtimeType()
                    .check(instance, {}, { jwtSecret: "test" })
                    .catch((error) => error);
            });
            await waitForCondition(() => chromium.connect.mock.calls.length >= 100, "calls to chromium.connect");

            const resetting = resetChrome();
            const resetReturnedBeforeRetirement = await settleWithin(resetting, 25);
            connections.forEach((connection, index) => connection.resolve(browsers[index]));
            await resetting;
            const results = await Promise.all(checks);

            expect(resetReturnedBeforeRetirement).toBe(false);
            expect(chromium.connect).toHaveBeenCalledTimes(100);
            expect(remote.mock.calls.every(([callStore, _id, userID]) => callStore === store && userID === 11)).toBe(
                true
            );
            expect(results.every((result) => result instanceof Error)).toBe(true);
            expect(browsers.every((browser) => browser.close.mock.calls.length === 1)).toBe(true);
        } finally {
            remote.mockRestore();
        }
    });

    test("resetRemoteBrowser waits only for the matching pending user and browser", async () => {
        const connections = [deferred(), deferred()];
        const browsers = [successfulBrowser(), successfulBrowser()];
        const remote = spyOn(RemoteBrowser, "get").mockImplementation(async (_store, id, _userID) => ({
            id,
            name: `remote ${id}`,
            url: `ws://remote-${id}.test/browser`,
        }));
        chromium.connect.mockImplementation((url) => connections[Number(url.match(/remote-(\d+)/)?.[1]) - 7].promise);
        const checks = [7, 8].map((remoteBrowser) => {
            const instance = monitor();
            Object.assign(instance, { remote_browser: remoteBrowser, user_id: 11 });
            return runtimeType()
                .check(instance, {}, { jwtSecret: "test" })
                .catch((error) => error);
        });
        try {
            await waitForCondition(() => chromium.connect.mock.calls.length >= 2, "calls to chromium.connect");

            const resetting = resetRemoteBrowser(7, 11);
            const resetReturnedBeforeRetirement = await settleWithin(resetting, 25);
            connections[0].resolve(browsers[0]);
            await resetting;

            expect(resetReturnedBeforeRetirement).toBe(false);
            expect(remote.mock.calls).toEqual([
                [store, 7, 11],
                [store, 8, 11],
            ]);
            expect(await checks[0]).toBeInstanceOf(Error);
            expect(browsers[0].close).toHaveBeenCalledTimes(1);
            expect(await settleWithin(checks[1], 25)).toBe(false);
            expect(browsers[1].close).not.toHaveBeenCalled();

            connections[1].resolve(browsers[1]);
            expect(await checks[1]).toBeUndefined();
            expect(browsers[1].close).not.toHaveBeenCalled();
        } finally {
            remote.mockRestore();
        }
    });

    test("one reset retires one hundred independent remote owners", async () => {
        const browsers = Array.from({ length: 100 }, () => successfulBrowser());
        const remote = spyOn(RemoteBrowser, "get").mockImplementation(async (_store, id, _userID) => ({
            id,
            name: `remote ${id}`,
            url: `ws://remote-${id}.test/browser`,
        }));
        chromium.connect.mockImplementation(async (url) => browsers[Number(url.match(/remote-(\d+)/)?.[1]) - 1]);
        try {
            await Promise.all(
                browsers.map((_, index) => {
                    const instance = monitor();
                    Object.assign(instance, { id: index + 1, remote_browser: index + 1, user_id: 11 });
                    return runtimeType().check(instance, {}, { jwtSecret: "test" });
                })
            );

            await resetChrome();

            expect(chromium.connect).toHaveBeenCalledTimes(100);
            expect(remote.mock.calls.every(([callStore, _id, userID]) => callStore === store && userID === 11)).toBe(
                true
            );
            expect(browsers.every((browser) => browser.close.mock.calls.length === 1)).toBe(true);
        } finally {
            remote.mockRestore();
        }
    });

    test("Monitor.stop() cancels a hung browser.newContext() and closes its browser", async () => {
        const newContext = deferred();
        const close = mock(async () => undefined);
        const context = {
            newPage: mock(async () => {
                throw new Error("late context cleanup");
            }),
            close: mock(async () => undefined),
        };
        const browser = {
            isConnected: () => true,
            newContext: mock(() => newContext.promise),
            close,
        };
        useBrowser(browser);
        const instance = monitor();
        instance.activeHeartbeatAbortController = new AbortController();
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => browser.newContext.mock.calls.length >= 1, "calls to browser.newContext");

        const stopping = instance.stop();
        const stoppedWithoutReleasingProvider = await settleWithin(stopping, 350);
        if (!stoppedWithoutReleasingProvider) {
            newContext.resolve(context);
        }
        await stopping;

        expect(stoppedWithoutReleasingProvider).toBe(true);
        expect(await check).toMatchObject({ message: "Monitor stopped" });
        expect(close).toHaveBeenCalledTimes(1);
    });

    test("Monitor.stop() bounds a hung context.close() and invalidates its browser", async () => {
        const contextClosed = deferred();
        const close = mock(async () => undefined);
        const context = {
            newPage: mock(async () => successfulPage()),
            close: mock(() => contextClosed.promise),
        };
        const browser = {
            isConnected: () => true,
            newContext: mock(async () => context),
            close,
        };
        useBrowser(browser);
        const instance = monitor();
        instance.activeHeartbeatAbortController = new AbortController();
        const heartbeat = {};
        const check = runtimeType()
            .check(instance, heartbeat, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => context.close.mock.calls.length >= 1, "calls to context.close");

        const stopping = instance.stop();
        const stoppedWithoutReleasingProvider = await settleWithin(stopping, 350);
        if (!stoppedWithoutReleasingProvider) {
            contextClosed.resolve();
        }
        await stopping;

        expect(stoppedWithoutReleasingProvider).toBe(true);
        expect(await check).toMatchObject({ message: "Monitor stopped" });
        expect(close).toHaveBeenCalledTimes(1);
        expect(heartbeat.status).toBeUndefined();
    });

    test("Monitor.stop() actively aborts a real-browser check before its configured deadline", async () => {
        const newContext = deferred();
        const browser = successfulBrowser({ newContext: mock(() => newContext.promise) });
        useBrowser(browser);
        const instance = monitor(5);
        instance.activeHeartbeatAbortController = new AbortController();
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => browser.newContext.mock.calls.length >= 1, "calls to browser.newContext");

        const started = performance.now();
        await instance.stop();

        expect(performance.now() - started).toBeLessThan(300);
        expect(await check).toBeInstanceOf(Error);
        expect(browser.close).toHaveBeenCalledTimes(1);
    });

    test("Monitor.stop() waits for a pending local launch to retire", async () => {
        const launch = deferred();
        const lateBrowser = successfulBrowser();
        chromium.launch.mockReturnValue(launch.promise);
        const instance = monitor();
        instance.activeHeartbeatAbortController = new AbortController();
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => chromium.launch.mock.calls.length >= 1, "calls to chromium.launch");

        const stopping = instance.stop();
        const stopReturnedBeforeRetirement = await settleWithin(stopping, 25);
        launch.resolve(lateBrowser);
        await stopping;

        expect(stopReturnedBeforeRetirement).toBe(false);
        expect(await check).toBeInstanceOf(Error);
        expect(lateBrowser.close).toHaveBeenCalledTimes(1);
        const replacement = successfulBrowser();
        chromium.launch.mockResolvedValue(replacement);
        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });
        expect(chromium.launch).toHaveBeenCalledTimes(2);
    });

    test("resetChrome hard-bounds an acquisition that ignores its Playwright timeout", async () => {
        const launch = deferred();
        const lateBrowser = successfulBrowser();
        chromium.launch.mockReturnValue(launch.promise);
        const instance = monitor();
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        await waitForCondition(() => chromium.launch.mock.calls.length >= 1, "calls to chromium.launch");

        const started = performance.now();
        const resetting = resetChrome().catch((error) => error);
        expect(await settleWithin(resetting, 6_000)).toBe(true);
        const resetResult = await resetting;
        const elapsed = performance.now() - started;
        launch.resolve(lateBrowser);
        await waitForCondition(() => lateBrowser.close.mock.calls.length >= 1, "calls to lateBrowser.close");

        expect(elapsed).toBeGreaterThanOrEqual(5_400);
        expect(elapsed).toBeLessThan(6_000);
        expect(resetResult).toBeInstanceOf(Error);
        expect(resetResult.message).toBe("Browser acquisition did not retire within 5.5 seconds");
        expect(await check).toBeInstanceOf(Error);
        expect(lateBrowser.close).toHaveBeenCalledTimes(1);
    }, 7_000);

    test.each(["newPage", "goto", "screenshot"])(
        "the whole-check deadline cancels a hung %s operation",
        async (phase) => {
            jest.useFakeTimers();
            const reached = deferred();
            const hang = () => {
                reached.resolve();
                return new Promise(() => {});
            };
            const page = successfulPage();
            const context = successfulContext();
            if (phase === "newPage") {
                context.newPage.mockImplementation(hang);
            } else {
                page[phase].mockImplementation(hang);
                context.newPage.mockResolvedValue(page);
            }
            const browser = successfulBrowser({ newContext: mock(async () => context) });
            useBrowser(browser);
            const heartbeat = {};

            const check = runtimeType()
                .check(monitor(0.1), heartbeat, { jwtSecret: "test" })
                .catch((error) => error);
            await passDeadline([check], reached.promise);
            const result = await check;

            expect(result).toBeInstanceOf(Error);
            expect(browser.close).toHaveBeenCalledTimes(1);
            expect(context.close).toHaveBeenCalledTimes(1);
            expect(heartbeat.status).toBeUndefined();
        }
    );

    test("a hung browser close never trusts an untracked POSIX process handle", async () => {
        const close = deferred();
        const kill = mock(async () => undefined);
        const processKill = mock(() => true);
        const browserProcess = { kill, process: { kill: processKill } };
        const browser = successfulBrowser({
            newContext: mock(() => new Promise(() => {})),
            close: mock(() => close.promise),
        });
        browser._connection = { toImpl: () => ({ options: { browserProcess } }) };
        useBrowser(browser);
        const instance = monitor();
        instance.activeHeartbeatAbortController = new AbortController();
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => browser.newContext.mock.calls.length >= 1, "calls to browser.newContext");

        await instance.stop();

        expect(await check).toBeInstanceOf(Error);
        expect(browser.close).toHaveBeenCalledTimes(1);
        expect(kill).toHaveBeenCalledTimes(process.platform === "win32" ? 1 : 0);
        expect(processKill).not.toHaveBeenCalled();
    });

    test("a hung Playwright process kill does not retry a potentially stale POSIX PID", async () => {
        const kill = mock(() => new Promise(() => {}));
        const processKill = mock(() => true);
        const browser = successfulBrowser({
            newContext: mock(() => new Promise(() => {})),
            close: mock(() => new Promise(() => {})),
        });
        browser._connection = {
            toImpl: () => ({ options: { browserProcess: { kill, process: { kill: processKill } } } }),
        };
        useBrowser(browser);
        const instance = monitor();
        instance.activeHeartbeatAbortController = new AbortController();
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => browser.newContext.mock.calls.length >= 1, "calls to browser.newContext");

        await instance.stop();

        expect(await check).toBeInstanceOf(Error);
        if (process.platform === "win32") {
            expect(kill).toHaveBeenCalledTimes(1);
            expect(processKill).toHaveBeenCalledTimes(1);
            expect(processKill).toHaveBeenCalledWith("SIGKILL");
        } else {
            expect(kill).not.toHaveBeenCalled();
            expect(processKill).not.toHaveBeenCalled();
        }
    });

    test("one shared-browser timeout fails peers once and the next check relaunches", async () => {
        jest.useFakeTimers();
        const reached = deferred();
        const firstContext = deferred();
        const secondContext = deferred();
        const contexts = [firstContext, secondContext];
        const firstBrowser = successfulBrowser({
            newContext: mock(() => {
                const { promise } = contexts.shift();
                if (contexts.length === 0) {
                    reached.resolve();
                }
                return promise;
            }),
        });
        firstBrowser.close.mockImplementation(async () => {
            for (const pending of [firstContext, secondContext]) {
                pending.reject(new Error("shared browser closed"));
            }
        });
        const secondBrowser = successfulBrowser();
        chromium.launch.mockResolvedValueOnce(firstBrowser).mockResolvedValueOnce(secondBrowser);
        const first = monitor(0.1);
        const second = monitor(0.1);
        second.id = 2;

        const checks = [
            runtimeType()
                .check(first, {}, { jwtSecret: "test" })
                .catch((error) => error),
            runtimeType()
                .check(second, {}, { jwtSecret: "test" })
                .catch((error) => error),
        ];
        await passDeadline(checks, reached.promise);
        const results = await Promise.all(checks);
        await runtimeType().check(monitor(), {}, { jwtSecret: "test" });

        expect(results.every((result) => result instanceof Error)).toBe(true);
        expect(firstBrowser.close).toHaveBeenCalledTimes(1);
        expect(chromium.launch).toHaveBeenCalledTimes(2);
    });

    test("two hundred concurrent deadline races invalidate one shared browser without late success", async () => {
        jest.useFakeTimers();
        const reached = deferred();
        const pendingContexts = Array.from({ length: 200 }, () => deferred());
        const queue = [...pendingContexts];
        const browser = successfulBrowser({
            newContext: mock(() => {
                const { promise } = queue.shift();
                if (queue.length === 0) {
                    reached.resolve();
                }
                return promise;
            }),
        });
        browser.close.mockImplementation(async () => {
            for (const pending of pendingContexts) {
                pending.reject(new Error("shared browser closed"));
            }
        });
        useBrowser(browser);
        const heartbeats = Array.from({ length: 200 }, () => ({}));

        const checks = heartbeats.map((heartbeat, index) => {
            const instance = monitor(0.1);
            instance.id = index + 1;
            return runtimeType()
                .check(instance, heartbeat, { jwtSecret: "test" })
                .catch((error) => error);
        });
        await passDeadline(checks, reached.promise);
        const results = await Promise.all(checks);

        expect(results.every((result) => result instanceof Error)).toBe(true);
        expect(heartbeats.every((heartbeat) => heartbeat.status === undefined)).toBe(true);
        expect(chromium.launch).toHaveBeenCalledTimes(1);
        expect(browser.close).toHaveBeenCalledTimes(1);
    });

    test("a late remote connection is disconnected and never cached after the deadline", async () => {
        jest.useFakeTimers();
        const reached = deferred();
        const remote = spyOn(RemoteBrowser, "get").mockResolvedValue({
            id: 7,
            name: "test remote",
            url: "ws://remote.test/browser",
        });
        const connection = deferred();
        const lateBrowser = successfulBrowser();
        chromium.connect.mockImplementation(() => {
            reached.resolve();
            return connection.promise;
        });
        const instance = monitor(0.1);
        Object.assign(instance, { remote_browser: 7, user_id: 11 });
        try {
            const check = runtimeType()
                .check(instance, {}, { jwtSecret: "test" })
                .catch((error) => error);
            await passDeadline([check], reached.promise);
            jest.useRealTimers();
            expect(await settleWithin(check, 50)).toBe(false);
            connection.resolve(lateBrowser);
            const result = await check;
            expect(result).toBeInstanceOf(Error);
            expect(remote).toHaveBeenCalledWith(store, 7, 11);
            expect(lateBrowser.close).toHaveBeenCalledTimes(1);
        } finally {
            remote.mockRestore();
        }
    });

    test("a remote browser with a hung close force-disconnects its Playwright channel", async () => {
        const remote = spyOn(RemoteBrowser, "get").mockResolvedValue({
            id: 8,
            name: "test remote",
            url: "ws://remote.test/browser",
        });
        const disconnect = mock(() => undefined);
        const browser = successfulBrowser({
            newContext: mock(() => new Promise(() => {})),
            close: mock(() => new Promise(() => {})),
            _connection: { close: disconnect },
        });
        chromium.connect.mockResolvedValue(browser);
        const instance = monitor();
        Object.assign(instance, {
            activeHeartbeatAbortController: new AbortController(),
            remote_browser: 8,
            user_id: 11,
        });
        const check = runtimeType()
            .check(instance, {}, { jwtSecret: "test" })
            .catch((error) => error);
        instance.activeHeartbeat = check.then(() => {});
        await waitForCondition(() => browser.newContext.mock.calls.length >= 1, "calls to browser.newContext");
        try {
            await instance.stop();
            expect(await check).toBeInstanceOf(Error);
            expect(remote).toHaveBeenCalledWith(store, 8, 11);
            expect(browser.close).toHaveBeenCalledTimes(1);
            expect(disconnect).toHaveBeenCalledTimes(1);
        } finally {
            remote.mockRestore();
        }
    });

    test("Chromium and remote-browser connection tests have hard acquisition deadlines", async () => {
        chromium.launch.mockReturnValue(new Promise(() => {}));
        chromium.connect.mockReturnValue(new Promise(() => {}));
        jest.useFakeTimers();
        try {
            const local = testChrome("#playwright_chromium").catch((error) => error);
            const remote = testRemoteBrowser("ws://remote.test/browser").catch((error) => error);
            await Promise.resolve();
            jest.advanceTimersByTime(30_000);

            expect(await local).toBeInstanceOf(Error);
            expect(await remote).toBeInstanceOf(Error);
        } finally {
            jest.useRealTimers();
        }
    });
});
