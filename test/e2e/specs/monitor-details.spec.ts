import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createManualMonitor, login, openFromDetails, restoreSqliteSnapshot } from "../util-test";

function captureClientErrors(page: Page) {
    const errors: Array<string> = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
        if (message.type() === "error") {
            errors.push(message.text());
        }
    });
    return errors;
}

test.beforeEach(async () => {
    expect((await restoreSqliteSnapshot()).ok).toBe(true);
});

test("renders monitor details when the initial monitor list arrives after login", async ({ page }) => {
    const monitorName = "Delayed monitor";
    await page.goto("/dashboard");
    await login(page);
    await createManualMonitor(page, monitorName);
    const monitorPath = new URL(page.url()).pathname;

    const errors = captureClientErrors(page);
    const { promise: heldList, resolve: holdList } = Promise.withResolvers<() => void>();
    await page.routeWebSocket(/\/ws$/, (browserSocket) => {
        const serverSocket = browserSocket.connectToServer();
        serverSocket.onMessage((message) => {
            if (JSON.parse(String(message)).event === "monitorList") {
                holdList(() => browserSocket.send(message));
                return;
            }
            browserSocket.send(message);
        });
    });

    await page.goto(monitorPath);
    const releaseList = await heldList;
    await expect(page.getByRole("link", { name: "Add New Monitor" })).toBeVisible();
    await expect(page.getByRole("heading", { name: monitorName })).toHaveCount(0);
    releaseList();
    await expect(page.getByRole("heading", { name: monitorName })).toBeVisible();
    expect(errors).toEqual([]);
});

test("opens a missing monitor URL without a client error", async ({ page }) => {
    const errors = captureClientErrors(page);

    await page.goto("/dashboard/999");
    await login(page);

    await expect(page.getByRole("status")).toHaveText("Monitor not found.");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Monitor");
    expect(errors).toEqual([]);
});

test("keeps the chosen period of the ping chart", async ({ page }) => {
    await page.goto("/dashboard");
    await login(page);
    await createManualMonitor(page, "Charted monitor");
    const errors = captureClientErrors(page);
    const period = page.locator(".btn-period-toggle");
    const choose = async (from: string, to: string) => {
        await expect(period).toHaveText(from);
        await period.click();
        await page.locator(".period-options").getByRole("button", { name: to, exact: true }).click();
        await expect(period).toHaveText(to);
        await expect(page.locator(".chart-wrapper")).not.toHaveClass(/loading/);
        await page.reload();
        await expect(period).toHaveText(to);
    };

    await choose("Recent", "24h");
    await choose("24h", "Recent");
    expect(errors).toEqual([]);
});

test("shows on the favicon that a monitor is down", async ({ page }) => {
    await page.goto("/dashboard");
    await login(page);
    await createManualMonitor(page, "Broken monitor");
    const icon = page.locator("link[rel=icon]");
    await expect(icon).toHaveAttribute("href", "/icon.svg");

    await openFromDetails(page, "Edit");
    await page.locator(".btn-danger", { hasText: "Down" }).click();
    await page.getByTestId("save-button").click();
    await expect(icon).toHaveAttribute("href", /^data:image\/png/);
    const badge = await icon.evaluate((link: HTMLLinkElement) => link.href);

    await page.locator(".btn-success", { hasText: "Up" }).click();
    await page.getByTestId("save-button").click();
    await expect(icon).not.toHaveAttribute("href", badge);
});
