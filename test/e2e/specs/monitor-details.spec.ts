import { expect, test, type Page } from "@playwright/test";
import { createManualMonitor, login, restoreSqliteSnapshot } from "../util-test";

function captureClientErrors(page: Page) {
    const errors: string[] = [];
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
