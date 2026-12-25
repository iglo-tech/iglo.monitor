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

test("a refusal to enable authentication is shown and does not reload the page", async ({ page }) => {
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((data) => {
            const { id, event, args } = JSON.parse(String(data));
            if (event === "setSettings" && args[0].disableAuth === false) {
                socket.send(JSON.stringify({ type: "reply", id, args: [{ ok: false, msg: "The disk is full." }] }));
            } else {
                server.send(data);
            }
        });
    });
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/security");
    await page.getByRole("button", { name: "Disable Auth" }).click();
    await page.locator("#current-password2").fill("admin123");
    await page.getByRole("button", { name: "I understand, please disable" }).click();
    await expectAfterPassword(page.getByText("Saved."));

    const enable = page.getByRole("button", { name: "Enable Auth" });
    await expect(enable).toBeVisible();
    await page.evaluate(() => document.body.setAttribute("data-not-reloaded", ""));
    await enable.click();
    await expect(page.getByText("The disk is full.")).toBeVisible();
    // By the time that another page is open, a reload would have replaced the document.
    await page.getByRole("link", { name: "General" }).click();
    await expect(page.locator("#serverTimezone")).toBeVisible();
    await expect(page.locator("body[data-not-reloaded]")).toHaveCount(1);
});
