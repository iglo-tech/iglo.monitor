import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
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

/** Breaks the connection of the page once, instead of delivering the first reply to this event. */
async function loseReply(page: Page, event: string) {
    let lostID: string | null = null;
    let isLost = false;
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((data) => {
            const message = JSON.parse(String(data));
            if (!isLost && message.event === event) {
                lostID = message.id;
            }
            server.send(data);
        });
        server.onMessage((data) => {
            const message = JSON.parse(String(data));
            if (!isLost && message.type === "reply" && message.id === lostID) {
                isLost = true;
                void socket.close();
            } else {
                socket.send(data);
            }
        });
    });
}

async function disableAuthentication(page: Page) {
    await page.goto("./settings/security");
    await page.getByRole("button", { name: "Disable Auth" }).click();
    await page.locator("#current-password2").fill("admin123");
    await page.getByRole("button", { name: "I understand, please disable" }).click();
}

test("the login appears after a reconnect if the reply to enabling authentication is lost", async ({
    page,
    context,
}) => {
    await page.goto("./dashboard");
    await login(page);
    await disableAuthentication(page);
    await expectAfterPassword(page.getByText("Saved."));

    const other = await context.newPage();
    await loseReply(other, "setSettings");
    await other.goto("./settings/security");
    await other.getByRole("button", { name: "Enable Auth" }).click();
    await expect(other.getByRole("button", { name: "Log in" })).toBeVisible({ timeout: 15_000 });
    await expect(other.getByRole("button", { name: "Enable Auth" })).toHaveCount(0);
});

test("the page shows authentication as disabled after a reconnect if the reply is lost", async ({ page }) => {
    await loseReply(page, "setSettings");
    await page.goto("./dashboard");
    await login(page);
    await disableAuthentication(page);
    await expect(page.getByRole("button", { name: "Enable Auth" })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".profile-pic").first()).not.toHaveText("A");
    await page.locator(".dropdown-profile-pic").first().click();
    await expect(page.locator(".dropdown-menu").getByRole("link", { name: "Settings" })).toBeVisible();
    await expect(page.locator(".dropdown-menu").getByRole("button", { name: "Log out" })).toHaveCount(0);
});

test("a short loss of the connection keeps the user logged in and what was typed", async ({ page }) => {
    await page.goto("./dashboard");
    await login(page);
    let connection: { close(): Promise<void> } | undefined;
    let logins = 0;
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        connection = socket;
        socket.onMessage((data) => {
            logins += JSON.parse(String(data)).event === "loginByToken" ? 1 : 0;
            server.send(data);
        });
    });
    await page.goto("./settings/monitor-history");
    const history = page.locator("#keepDataPeriodDays");
    await expect(history).toHaveValue("365");
    await page.evaluate(() => {
        new MutationObserver(() => {
            if (document.querySelector("#floatingPassword")) {
                document.body.setAttribute("data-login-shown", "");
            }
        }).observe(document.body, { childList: true, subtree: true });
    });
    await history.fill("42");
    await connection?.close();
    await expect.poll(() => logins, { timeout: 15_000 }).toBe(2);
    await page.locator(".dropdown-profile-pic").first().click();
    await expect(page.locator(".dropdown-menu").getByRole("button", { name: "Log out" })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    await expect(history).toHaveValue("42");
    await expect(page.locator("body[data-login-shown]")).toHaveCount(0);
});
