import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { login, restoreSqliteSnapshot } from "../util-test";
import { dataDir } from "../../../config/playwright.config";

const groupName = "Production";

interface StoredMonitor {
    name: string;
    type: string;
    active: number;
    parent: string | null;
    notifications: string | null;
}

function storedMonitors(): Array<StoredMonitor> {
    const sql =
        "SELECT m.name, m.type, m.active, p.name AS parent, " +
        "(SELECT group_concat(n.name) FROM monitor_notification mn " +
        "JOIN notification n ON n.id = mn.notification_id WHERE mn.monitor_id = m.id) AS notifications " +
        "FROM monitor m LEFT JOIN monitor p ON p.id = m.parent ORDER BY m.id";
    const script = [
        'import { Database } from "bun:sqlite";',
        "console.log(JSON.stringify(new Database(process.argv[1]).query(process.argv[2]).all()));",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), sql], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const monitors: Array<StoredMonitor> = JSON.parse(result.stdout);
    return monitors;
}

async function addNotification(page: Page, name: string, ...switches: Array<string>) {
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
}

async function fillMonitor(page: Page, name: string) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill(name);
}

async function chooseNewGroup(page: Page) {
    await page
        .locator(".input-group", { has: page.locator("#monitorGroupSelector") })
        .getByRole("button")
        .click();
    await page.getByLabel("Group Name").fill(groupName);
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByLabel("Group Name")).toBeHidden();
}

test.describe("Group created from the monitor form", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./settings/notifications");
        await expect(
            page.getByPlaceholder("Username").or(page.getByRole("button", { name: "Set Up Notification" }))
        ).toBeVisible();
    });

    test("stores the group and its child, with default notifications on the group", async ({ page }) => {
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
            await page.goto("./settings/notifications");
        }
        await addNotification(page, "Default alerts", "Default enabled");
        await addNotification(page, "Optional alerts");

        await fillMonitor(page, "child");
        await chooseNewGroup(page);
        await page.getByLabel("Default alerts").uncheck();
        await page.getByLabel("Optional alerts").check();
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");
        await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();

        await expect.poll(storedMonitors).toEqual([
            { name: groupName, type: "group", active: 1, parent: null, notifications: "Default alerts" },
            { name: "child", type: "manual", active: 1, parent: groupName, notifications: "Optional alerts" },
        ]);
    });

    test("moves an existing monitor into a new group", async ({ page }) => {
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }
        await fillMonitor(page, "child");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("child");
        await chooseNewGroup(page);
        await page.getByTestId("save-button").click();

        await expect.poll(storedMonitors).toEqual([
            { name: "child", type: "manual", active: 1, parent: groupName, notifications: null },
            { name: groupName, type: "group", active: 1, parent: null, notifications: null },
        ]);
    });

    test("reuses the stored group when saving the child is retried", async ({ page }) => {
        let rejected = false;
        await page.routeWebSocket(/./, (socket) => {
            const server = socket.connectToServer();
            socket.onMessage((data) => {
                const message = JSON.parse(String(data));
                if (!rejected && message.event === "add" && message.args[0].type === "manual") {
                    rejected = true;
                    message.args[0].interval = 0;
                    server.send(JSON.stringify(message));
                } else {
                    server.send(data);
                }
            });
        });
        await page.reload();
        await expect(
            page.getByPlaceholder("Username").or(page.getByRole("button", { name: "Set Up Notification" }))
        ).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }

        await fillMonitor(page, "child");
        await chooseNewGroup(page);
        await page.getByTestId("save-button").click();
        await expect(page.getByText(/Interval must be an integer/)).toBeVisible();
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        await expect.poll(storedMonitors).toEqual([
            { name: groupName, type: "group", active: 1, parent: null, notifications: null },
            { name: "child", type: "manual", active: 1, parent: groupName, notifications: null },
        ]);
    });
});
