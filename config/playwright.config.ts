import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// One server per Playwright process. scripts/verify runs several shards at once
// and gives each its own port, data directory, and output directory.
const projectRoot = path.join(import.meta.dirname, "..");
const port = Number(process.env.IGLO_E2E_PORT || 30001);
export const url = `http://localhost:${port}`;
export const dataDir = path.resolve(projectRoot, process.env.IGLO_E2E_DATA_DIR || "data/playwright-test");
const outputRoot = path.resolve(projectRoot, process.env.IGLO_E2E_OUTPUT_DIR || "private");
const chromiumExecutablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
const reuseExistingServer = process.env.PLAYWRIGHT_REUSE_SERVER === "1";
const desktopChrome = {
    ...devices["Desktop Chrome"],
    launchOptions: {
        // Without a GPU, the blur behind a dialog takes a fifth of the CPU time of a test that opens dialogs.
        args: ["--blink-settings=prefersReducedTransparency=true"],
        ...(chromiumExecutablePath ? { executablePath: chromiumExecutablePath } : {}),
    },
};

export default defineConfig({
    // Look for test files in the "tests" directory, relative to this configuration file.
    testDir: "../test/e2e/specs",
    outputDir: path.join(outputRoot, "playwright-test-results"),
    fullyParallel: false,

    // Fail the build on CI if you accidentally left test.only in the source code.
    forbidOnly: !!process.env.CI,

    // Retry on CI only.
    retries: process.env.CI ? 2 : 0,

    // Only the sum of many short steps needs this long, on a busy machine. Each step has its own limit below.
    timeout: 120_000,

    // Opt out of parallel tests on CI.
    workers: 1,

    // Reporter to use
    reporter: [
        [
            "html",
            {
                outputFolder: path.join(outputRoot, "playwright-report"),
                open: "never",
            },
        ],
    ],

    use: {
        // Base URL to use in actions like `await page.goto('/')`.
        baseURL: url,
        locale: "en-US",

        actionTimeout: 30_000,
        navigationTimeout: 30_000,

        // A retry often passes, so only the trace of the first failure shows the cause. Every first attempt is
        // recorded, and snapshots would make the run about a third slower.
        trace: { mode: "retain-on-first-failure", screenshots: false, snapshots: false, sources: false },
    },

    // Configure projects for major browsers.
    projects: [
        {
            name: "run-once setup",
            testMatch: /setup-process\.once\.ts/,
            use: desktopChrome,
        },
        {
            name: "specs",
            use: desktopChrome,
            dependencies: ["run-once setup"],
        },
        /*
        {
            name: "firefox",
            use: { browserName: "firefox" }
        },*/
    ],

    // Run your local dev server before starting the tests.
    webServer: {
        command: `bun scripts/test/remove-playwright-test-data.ts && NODE_ENV=development bun src/server/server.ts --port=${port} --data-dir=${JSON.stringify(dataDir)}`,
        env: { IGLO_E2E_DATA_DIR: dataDir },
        url,
        reuseExistingServer,
        cwd: "../",
    },
});
