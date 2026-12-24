// @ts-nocheck
import { expect, test } from "@playwright/test";
import { url as serverUrl } from "../../config/playwright.config.ts";

/**
 * @param {TestInfo} testInfo Test info
 * @param {Page} page Page
 * @returns {Promise<void>}
 */
export async function screenshot(testInfo, page) {
    const screenshot = await page.screenshot();
    await testInfo.attach("screenshot", {
        body: screenshot,
        contentType: "image/png",
    });
}

/**
 * Waits for what the page shows once the server has checked a password, or hashed one or an API key. That is slow on
 * purpose, and much slower on a busy machine, so it does not count against the time limit of the test.
 * @param {Locator} locator What the page shows then
 * @returns {Promise<void>}
 */
export async function expectAfterPassword(locator) {
    const timeout = 30_000;
    test.setTimeout(test.info().timeout + timeout);
    await expect(locator).toBeVisible({ timeout });
}

/**
 * @param {Page} page Page
 * @returns {Promise<void>}
 */
export async function login(page) {
    // Login
    await page.getByPlaceholder("Username").click();
    await page.getByPlaceholder("Username").fill("admin");
    await page.getByPlaceholder("Username").press("Tab");
    await page.getByPlaceholder("Password", { exact: true }).fill("admin123");
    await page.getByLabel("Remember me").check();
    await page.getByRole("button", { name: "Log in" }).click();
    await expectAfterPassword(page.getByRole("link", { name: "Add New Monitor" }));
}

/**
 * Turns off smooth scrolling. A click can miss its link while the page still moves, and nothing happens then.
 * @param {Page} page Page
 * @returns {Promise<void>}
 */
export async function stopSmoothScrolling(page) {
    await page.emulateMedia({ reducedMotion: "reduce" });
}

/**
 * Opens the form for a new monitor through the links of the app, without a reload.
 * @param {Page} page Page
 * @returns {Promise<void>}
 */
export async function openAddFormInApp(page) {
    await stopSmoothScrolling(page);
    await page.getByRole("link", { name: "Dashboard" }).first().click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.getByRole("link", { name: "Add New Monitor" }).click();
}

/**
 * Clicks a link of the details page once that page has slid in. Until then the link moves, and a click can miss it.
 * @param {Page} page Page
 * @param {string} name Name of the link, such as Edit or Clone
 * @returns {Promise<void>}
 */
export async function openFromDetails(page, name) {
    const link = page.getByRole("link", { name, exact: true });
    await expect(link).toBeVisible();
    await expect(page.locator(".slide-fade-enter-active")).toHaveCount(0);
    await link.click();
}

export async function createManualMonitor(page, name) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill(name);
    await page.getByTestId("save-button").click();
    await page.waitForURL("/dashboard/*");
}

export async function selectAffectedMonitor(page, name) {
    await page.locator("#affected_monitors").locator("..").click();
    await page.getByRole("option", { name, exact: true }).click();
}

/**
 * Makes a request to the server to take a snapshot of the SQLite database.
 * @param {Page|null} page Page
 * @returns {Promise<Response>} Promise of response from snapshot request.
 */
export async function takeSqliteSnapshot(page = null) {
    if (page) {
        return page.goto("./_e2e/take-sqlite-snapshot");
    } else {
        return fetch(`${serverUrl}/_e2e/take-sqlite-snapshot`);
    }
}

/**
 * Makes a request to the server to restore the snapshot of the SQLite database.
 * @returns {Promise<Response>} Promise of response from restoration request.
 */
export async function restoreSqliteSnapshot() {
    return fetch(`${serverUrl}/_e2e/restore-sqlite-snapshot`);
}
