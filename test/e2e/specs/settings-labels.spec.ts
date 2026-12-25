import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

const pages = [
    "general",
    "appearance",
    "notifications",
    "reverse-proxy",
    "tags",
    "monitor-history",
    "docker-hosts",
    "remote-browsers",
    "security",
    "api-keys",
    "proxies",
    "about",
];

test.beforeEach(async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.goto("./dashboard");
    await login(page);
});

test("a click on a label of the general settings goes to its own field", async ({ page }) => {
    await page.goto("./settings/general");
    const labels = page.locator("form label[for]").filter({ visible: true });
    await expect(labels.filter({ hasText: "Chrome/Chromium Executable" })).toBeVisible();
    const count = await labels.count();
    expect(count).toBeGreaterThanOrEqual(6);
    for (let index = 0; index < count; index++) {
        const label = labels.nth(index);
        await label.click();
        const isOwnField = await label.evaluate((element) => {
            const field = document.activeElement;
            return field !== null && field !== document.body && element.parentElement?.contains(field) === true;
        });
        expect(isOwnField, `label "${(await label.innerText()).trim()}"`).toBe(true);
    }
});

test("no settings page uses an ID twice", async ({ page }) => {
    for (const name of pages) {
        await page.goto(`./settings/${name}`);
        await expect(page.locator(".settings-content .mx-3 > *").first()).toBeVisible();
        if (name === "security") {
            // These fields appear once the settings have arrived.
            await expect(page.getByRole("button", { name: "Update Password" })).toBeVisible();
        }
        const repeated = await page.evaluate(() => {
            const ids = Array.from(document.querySelectorAll("[id]"), ({ id }) => id);
            return ids.filter((id, index) => ids.indexOf(id) !== index);
        });
        expect(repeated, name).toEqual([]);
    }
});
