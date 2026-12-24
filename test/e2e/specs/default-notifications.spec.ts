import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { login, restoreSqliteSnapshot } from "../util-test";
import { dataDir } from "../../../config/playwright.config";

const defaultName = "Default alerts";
const optionalName = "Optional alerts";

async function addNotification(page: Page, name: string, ...switches: string[]) {
    const modal = page.locator(".modal").filter({ has: page.locator("#notification-type") });

    await page.getByRole("button", { name: "Set Up Notification" }).click();
    await expect(page.getByLabel("Notification Type")).toBeFocused();
    await page.getByLabel("Notification Type").selectOption("webhook");
    await page.getByLabel("Friendly Name").fill(name);
    await page.locator("#webhook-url").fill("http://127.0.0.1:9/");
    await page.locator("#webhook-request-body").selectOption("json");
    for (const label of switches) {
        await modal.locator(".form-check").filter({ hasText: label }).getByRole("checkbox").check();
    }
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
    await expect(page.locator(".notification-list li").filter({ hasText: name })).toBeVisible();
}

function storedNotifications(monitorName: string): string[] {
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'const rows = db.query("SELECT notification.name FROM monitor_notification JOIN notification ON notification.id = notification_id JOIN monitor ON monitor.id = monitor_id WHERE monitor.name = ? ORDER BY notification.name").all(process.argv[2]);',
        "console.log(JSON.stringify(rows.map((row) => row.name)));",
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), monitorName], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout) as string[];
}

async function fillManualMonitor(page: Page, name: string) {
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill(name);
}

async function save(page: Page) {
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

const routes: Record<string, (page: Page) => Promise<unknown>> = {
    "in-app navigation": async (page) => {
        await page.getByRole("link", { name: "Dashboard" }).first().click();
        await page.getByRole("link", { name: "Add New Monitor" }).click();
    },
    reload: async (page) => {
        await page.getByRole("link", { name: "Dashboard" }).first().click();
        await page.getByRole("link", { name: "Add New Monitor" }).click();
        await page.reload();
    },
    "direct URL": (page) => page.goto("./add"),
};

test.describe("Default notifications on new monitors", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./settings/notifications");
        await expect(
            page.getByPlaceholder("Username").or(page.getByRole("button", { name: "Set Up Notification" }))
        ).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
            await page.goto("./settings/notifications");
        }
        await addNotification(page, defaultName, "Default enabled");
        await addNotification(page, optionalName);
    });

    for (const [route, open] of Object.entries(routes)) {
        test(`preselects and stores only the default one via ${route}`, async ({ page }) => {
            await open(page);
            await expect(page.getByLabel(defaultName)).toBeChecked();
            await expect(page.getByLabel(optionalName)).not.toBeChecked();

            await fillManualMonitor(page, route);
            await save(page);

            expect(storedNotifications(route)).toEqual([defaultName]);
        });
    }

    test("respects deselection and does not carry choices over to the next form", async ({ page }) => {
        await routes["in-app navigation"](page);
        await page.getByLabel(defaultName).uncheck();
        await page.getByLabel(optionalName).check();
        await fillManualMonitor(page, "deselected");
        await save(page);
        expect(storedNotifications("deselected")).toEqual([optionalName]);

        await page.getByRole("link", { name: "Add New Monitor" }).click();
        await expect(page.getByLabel(defaultName)).toBeChecked();
        await expect(page.getByLabel(optionalName)).not.toBeChecked();

        await page.goto("./add");
        await page.getByLabel(defaultName).uncheck();
        await fillManualMonitor(page, "none");
        await save(page);
        expect(storedNotifications("none")).toEqual([]);

        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(page.getByLabel(defaultName)).not.toBeChecked();
        await expect(page.getByLabel(optionalName)).not.toBeChecked();
    });

    test("keeps a monitor's own selection on edit and clone, and applies to existing monitors", async ({ page }) => {
        await page.goto("./add");
        await page.getByLabel(defaultName).uncheck();
        await page.getByLabel(optionalName).check();
        await fillManualMonitor(page, "source");
        await save(page);
        const details = page.url();

        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(page.getByLabel(optionalName)).toBeChecked();
        await expect(page.getByLabel(defaultName)).not.toBeChecked();
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true }).last()).toBeVisible();
        expect(storedNotifications("source")).toEqual([optionalName]);

        await page.goto(details);
        await page.getByRole("link", { name: "Clone" }).click();
        await expect(page.getByLabel(optionalName)).toBeChecked();
        await expect(page.getByLabel(defaultName)).not.toBeChecked();
        await page.getByTestId("friendly-name-input").fill("cloned");
        await save(page);
        expect(storedNotifications("cloned")).toEqual([optionalName]);

        await page.goto("./settings/notifications");
        await addNotification(page, "Applied alerts", "Apply on all existing monitors");
        expect(storedNotifications("source")).toEqual(["Applied alerts", optionalName]);
    });
});
