import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

test.beforeEach(async () => {
    await restoreSqliteSnapshot();
});

test("a save keeps what another tab has changed since the page was opened", async ({ page, context }) => {
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/monitor-history");
    const history = page.locator("#keepDataPeriodDays");
    // What the server uses while nothing is stored.
    await expect(history).toHaveValue("365");

    const older = await context.newPage();
    await older.goto("./settings/general");
    const baseURL = older.getByPlaceholder("https://", { exact: true });
    // The page has loaded the settings.
    await expect(older.locator("select").last()).toHaveValue(/./);

    await history.fill("42");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();

    await baseURL.fill("https://monitor.test");
    await older.getByRole("button", { name: "Save" }).click();
    await expect(older.getByText("Saved.")).toBeVisible();

    await page.reload();
    await expect(history).toHaveValue("42");
    await page.goto("./settings/general");
    await expect(page.getByPlaceholder("https://", { exact: true })).toHaveValue("https://monitor.test");
});
