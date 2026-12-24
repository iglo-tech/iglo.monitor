import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import os from "node:os";
import { chromium } from "playwright-core";
import type { Browser, BrowserServer } from "playwright-core";
import { RealBrowserMonitorType } from "@/server/monitor-types/real-browser-monitor-type";

const TIME_LIMIT = 60_000;
const executable = chromium.executablePath();
const browsers = new RealBrowserMonitorType(
    {},
    {},
    { screenshotDir: os.tmpdir(), allowAnyExecutable: true, installChromium: false, searchPath: "" }
);

let server: BrowserServer;
let browser: Browser;

beforeAll(async () => {
    [server, browser] = await Promise.all([chromium.launchServer(), chromium.launch()]);
}, TIME_LIMIT);

afterAll(() => Promise.all([server?.close(), browser?.close()]), TIME_LIMIT);

/** The next browser that is closed never answers. Returns that browser once `work` has ended. */
async function withHungClose(work: () => Promise<string | boolean>) {
    const closed: Array<Browser> = [];
    const close = spyOn(Object.getPrototypeOf(browser), "close").mockImplementationOnce(function (this: Browser) {
        closed.push(this);
        return Promise.withResolvers<void>().promise;
    });
    try {
        await work();
    } finally {
        close.mockRestore();
    }
    expect(closed).toHaveLength(1);
    return closed[0];
}

async function waitUntilDisconnected(hung: Browser) {
    const { promise, resolve } = Promise.withResolvers<Browser>();
    hung.once("disconnected", resolve);
    if (hung.isConnected()) {
        await promise;
    }
}

test.each([
    ["local", () => browsers.testChrome(executable)],
    ["remote", () => browsers.testRemoteBrowser(server.wsEndpoint())],
])(
    "a %s browser that does not close goes away, and the next checks work",
    async (_kind, work) => {
        const hung = await withHungClose(work);

        await waitUntilDisconnected(hung);
        expect(browser.isConnected()).toBe(true);
        expect(await browsers.testChrome(executable)).toBe(browser.version());
        expect(await browsers.testRemoteBrowser(server.wsEndpoint())).toBe(true);
    },
    TIME_LIMIT
);
