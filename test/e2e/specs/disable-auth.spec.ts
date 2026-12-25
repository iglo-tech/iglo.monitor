import { expect, test } from "@playwright/test";
import { expectAfterPassword, login, restoreSqliteSnapshot } from "../util-test";

test.beforeEach(async () => {
    await restoreSqliteSnapshot();
});

test("a wrong password for disabling authentication keeps the user logged in", async ({ page }) => {
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/security");
    await page.getByRole("button", { name: "Disable Auth" }).click();
    await page.locator("#current-password2").fill("wrong-password");
    await page.getByRole("button", { name: "I understand, please disable" }).click();
    await expectAfterPassword(page.getByText("Incorrect current password"));

    await expect(page.locator("#logout-btn")).toContainText("admin");
    await expect(page.locator(".profile-pic").first()).toHaveText("A");
    await page.locator(".dropdown-profile-pic").first().click();
    await expect(page.locator(".dropdown-menu").getByRole("button", { name: "Log out" })).toBeVisible();
});

test("authentication that is disabled and enabled again asks for a login", async ({ page }) => {
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/security");
    await page.getByRole("button", { name: "Disable Auth" }).click();
    await page.locator("#current-password2").fill("admin123");
    await page.getByRole("button", { name: "I understand, please disable" }).click();
    await expectAfterPassword(page.getByText("Saved."));
    await page.getByRole("button", { name: "Enable Auth" }).click();
    await expect(page.getByRole("button", { name: "Log in" })).toBeVisible();
});
