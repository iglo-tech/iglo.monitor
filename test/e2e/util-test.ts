import { expect, test } from "@playwright/test";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { url as serverUrl } from "../../config/playwright.config";

/**
 * @param testInfo Test info
 * @param page Page
 */
export async function screenshot(testInfo: TestInfo, page: Page): Promise<void> {
    const screenshot = await page.screenshot();
    await testInfo.attach("screenshot", {
        body: screenshot,
        contentType: "image/png",
    });
}

/**
 * Waits for what the page shows once the server has checked a password, or hashed one or an API key. That is slow on
 * purpose, and much slower on a busy machine, so it does not count against the time limit of the test.
 * @param locator What the page shows then
 */
export async function expectAfterPassword(locator: Locator): Promise<void> {
    const timeout = 30_000;
    test.setTimeout(test.info().timeout + timeout);
    await expect(locator).toBeVisible({ timeout });
}

/**
 * @param page Page
 */
export async function login(page: Page): Promise<void> {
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
 * @param page Page
 */
export async function stopSmoothScrolling(page: Page): Promise<void> {
    await page.emulateMedia({ reducedMotion: "reduce" });
}

/**
 * Opens the form for a new monitor through the links of the app, without a reload.
 * @param page Page
 */
export async function openAddFormInApp(page: Page): Promise<void> {
    await stopSmoothScrolling(page);
    await page.getByRole("link", { name: "Dashboard" }).first().click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await page.getByRole("link", { name: "Add New Monitor" }).click();
}

/**
 * Clicks a link of the details page once that page has slid in. Until then the link moves, and a click can miss it.
 * @param page Page
 * @param name Name of the link, such as Edit or Clone
 */
export async function openFromDetails(page: Page, name: string): Promise<void> {
    const link = page.getByRole("link", { name, exact: true });
    await expect(link).toBeVisible();
    await expect(page.locator(".slide-fade-enter-active")).toHaveCount(0);
    await link.click();
}

export async function createManualMonitor(page: Page, name: string): Promise<void> {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill(name);
    await page.getByTestId("save-button").click();
    await page.waitForURL("/dashboard/*");
}

export async function selectAffectedMonitor(page: Page, name: string): Promise<void> {
    await page.locator("#affected_monitors").locator("..").click();
    await page.getByRole("option", { name, exact: true }).click();
}

/**
 * Makes a request to the server to take a snapshot of the SQLite database.
 * @param page Page
 * @returns Promise of response from snapshot request.
 */
export async function takeSqliteSnapshot(page: Page | null = null) {
    if (page) {
        return page.goto("./_e2e/take-sqlite-snapshot");
    } else {
        return fetch(`${serverUrl}/_e2e/take-sqlite-snapshot`);
    }
}

/**
 * Makes a request to the server to restore the snapshot of the SQLite database.
 * @returns Promise of response from restoration request.
 */
export async function restoreSqliteSnapshot(): Promise<Response> {
    return fetch(`${serverUrl}/_e2e/restore-sqlite-snapshot`);
}
