import { expect, test } from "@playwright/test";
import type { BrowserContext, Page, WebSocketRoute } from "@playwright/test";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { expectAfterPassword, login, openAddFormInApp, restoreSqliteSnapshot, openFromDetails } from "../util-test";
import { dataDir } from "../../../config/playwright.config";

const defaultName = "Default alerts";
const optionalName = "Optional alerts";
const otherName = "Other account alerts";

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
    await expect(page.locator(".notification-list li").filter({ hasText: name })).toBeVisible();
}

function storedNames(sql: string, monitorName: string): Array<string> {
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'db.run("PRAGMA busy_timeout = 5000");',
        "const rows = db.query(process.argv[2]).all(process.argv[3]);",
        "console.log(JSON.stringify(rows.map((row) => row.name)));",
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), sql, monitorName], {
        encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const names: Array<string> = JSON.parse(result.stdout);
    return names;
}

const storedNotifications = (monitorName: string) =>
    storedNames(
        "SELECT notification.name FROM monitor_notification JOIN notification ON notification.id = notification_id JOIN monitor ON monitor.id = monitor_id WHERE monitor.name = ? ORDER BY notification.name",
        monitorName
    );

const storedGroup = (monitorName: string) =>
    storedNames(
        "SELECT parent.name FROM monitor JOIN monitor AS parent ON parent.id = monitor.parent WHERE monitor.name = ?",
        monitorName
    );

/** Changes rows the way an old version may have left them, without foreign key checks. */
function changeDatabase(sql: string) {
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'db.run("PRAGMA busy_timeout = 5000");',
        'db.run("PRAGMA foreign_keys = OFF");',
        "db.run(process.argv[2]);",
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), sql], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
}

async function deleteOpenNotification(page: Page) {
    const modal = page.locator(".modal.show").filter({ has: page.locator("#notification-type") });
    await modal.getByRole("button", { name: "Delete" }).click();
    await page.locator(".modal.show").filter({ hasText: "Are you sure" }).getByRole("button", { name: "Yes" }).click();
    await expect(modal).toBeHidden();
}

async function fillManualMonitor(page: Page, name: string) {
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill(name);
}

async function save(page: Page) {
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

/** A second account with a default notification of its own, which logs in from another tab. */
async function logInOtherAccount(context: BrowserContext) {
    changeDatabase(
        "INSERT INTO user (username, password, active) SELECT 'other', password, 1 FROM user WHERE username = 'admin'"
    );
    changeDatabase(
        `INSERT INTO notification (name, config, active, is_default, user_id) SELECT '${otherName}', config, active, 1, (SELECT id FROM user WHERE username = 'other') FROM notification WHERE name = '${defaultName}'`
    );
    const otherTab = await context.newPage();
    await otherTab.goto("./settings/security");
    await otherTab.locator("#logout-btn").click();
    await otherTab.getByPlaceholder("Username").fill("other");
    await otherTab.getByPlaceholder("Password", { exact: true }).fill("admin123");
    await otherTab.getByLabel("Remember me").check();
    await otherTab.getByRole("button", { name: "Log in" }).click();
    await expectAfterPassword(otherTab.locator("#logout-btn"));
    await otherTab.close();
}

async function chooseNewGroup(page: Page, name: string) {
    await page
        .locator(".input-group", { has: page.locator("#monitorGroupSelector") })
        .getByRole("button")
        .click();
    await page.getByLabel("Group Name").fill(name);
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByLabel("Group Name")).toBeHidden();
}

/** Switches "Default enabled" of a stored notification from another tab. */
async function setDefaultElsewhere(context: BrowserContext, name: string, isDefault: boolean) {
    const otherTab = await context.newPage();
    await otherTab.goto("./settings/notifications");
    await otherTab
        .locator(".notification-list li")
        .filter({ hasText: name })
        .getByText("Edit", { exact: true })
        .click();
    const modal = otherTab.locator(".modal.show");
    await modal
        .locator(".form-check")
        .filter({ hasText: "Default enabled" })
        .getByRole("checkbox")
        .setChecked(isDefault);
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
    await otherTab.close();
}

/** Opens Add, or Clone of a monitor that has the default notification. */
async function openNewForm(page: Page, form: string) {
    await page.goto("./add");
    if (form === "Clone") {
        await fillManualMonitor(page, "source");
        await save(page);
        await openFromDetails(page, "Clone");
    } else {
        await page.getByTestId("monitor-type-select").selectOption("manual");
    }
    await expect(page.getByLabel(defaultName)).toBeChecked();
}

const routes = {
    "in-app navigation": openAddFormInApp,
    reload: async (page: Page) => {
        await openAddFormInApp(page);
        await page.reload();
    },
    "direct URL": (page: Page) => page.goto("./add"),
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

        await openFromDetails(page, "Edit");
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

        await openFromDetails(page, "Edit");
        await expect(page.getByLabel(optionalName)).toBeChecked();
        await expect(page.getByLabel(defaultName)).not.toBeChecked();
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true }).last()).toBeVisible();
        expect(storedNotifications("source")).toEqual([optionalName]);

        await page.goto(details);
        await openFromDetails(page, "Clone");
        await expect(page.getByLabel(optionalName)).toBeChecked();
        await expect(page.getByLabel(defaultName)).not.toBeChecked();
        await page.getByTestId("friendly-name-input").fill("cloned");
        await save(page);
        expect(storedNotifications("cloned")).toEqual([optionalName]);

        await page.goto("./settings/notifications");
        await addNotification(page, "Applied alerts", "Apply on all existing monitors");
        expect(storedNotifications("source")).toEqual(["Applied alerts", optionalName]);
    });

    test("saves a new monitor whose selected notification is deleted in another tab", async ({ page, context }) => {
        await page.goto("./add");
        await expect(page.getByLabel(defaultName)).toBeChecked();
        await page.getByLabel(optionalName).check();
        await fillManualMonitor(page, "deleted elsewhere");

        const otherTab = await context.newPage();
        await otherTab.goto("./settings/notifications");
        await otherTab
            .locator(".notification-list li")
            .filter({ hasText: defaultName })
            .getByText("Edit", { exact: true })
            .click();
        await deleteOpenNotification(otherTab);

        await expect(page.getByLabel(defaultName)).toHaveCount(0);
        await save(page);
        expect(storedNotifications("deleted elsewhere")).toEqual([optionalName]);
    });

    test("saves an edited monitor whose notification is deleted in the dialog of the form", async ({ page }) => {
        await page.goto("./add");
        await page.getByLabel(optionalName).check();
        await fillManualMonitor(page, "deleted here");
        await save(page);
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        const choice = page.locator(".form-switch", { hasText: defaultName });
        await expect(choice.getByRole("checkbox")).toBeChecked();
        await choice.getByRole("link", { name: "Edit" }).click();
        await deleteOpenNotification(page);
        await expect(choice).toHaveCount(0);

        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        expect(storedNotifications("deleted here")).toEqual([optionalName]);
    });

    test("clones a monitor of an old database that has a link to a deleted notification", async ({ page }) => {
        await page.goto("./add");
        await fillManualMonitor(page, "old");
        await save(page);
        changeDatabase(
            "INSERT INTO monitor_notification (monitor_id, notification_id) SELECT id, 999 FROM monitor WHERE name = 'old'"
        );
        await page.getByRole("link", { name: "Clone" }).click();
        await expect(page.getByLabel(defaultName)).toBeChecked();
        await page.getByTestId("friendly-name-input").fill("cloned");
        await save(page);
        expect(storedNotifications("cloned")).toEqual([defaultName]);
    });

    test("keeps a notification without an owner on edit and clone, although the form does not show it", async ({
        page,
    }) => {
        await page.goto("./add");
        await fillManualMonitor(page, "source");
        await save(page);
        const details = page.url();
        changeDatabase(`UPDATE notification SET user_id = NULL WHERE name = '${defaultName}'`);

        await page.goto(details);
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(page.getByLabel(optionalName)).toBeVisible();
        await expect(page.getByLabel(defaultName)).toHaveCount(0);
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        expect(storedNotifications("source")).toEqual([defaultName]);

        await page.goto(details);
        await page.getByRole("link", { name: "Clone" }).click();
        await expect(page.getByTestId("friendly-name-input")).toHaveValue(/source/);
        await page.getByTestId("friendly-name-input").fill("cloned");
        await save(page);
        expect(storedNotifications("cloned")).toEqual([defaultName]);
    });

    test("keeps the notifications if a reconnect brings another list, and then none", async ({ page }) => {
        await page.goto("./add");
        await page.getByLabel(optionalName).check();
        await fillManualMonitor(page, "reconnected");
        await save(page);

        const names = [defaultName, optionalName];
        const connections: Array<WebSocketRoute> = [];
        await page.routeWebSocket(/./, (socket) => {
            const connection = connections.push(socket);
            const server = socket.connectToServer();
            server.onMessage((data) => {
                const isList = String(data).includes('"event":"notificationList"');
                if (isList && connection === 2) {
                    socket.send(JSON.stringify({ ...JSON.parse(String(data)), args: [[]] }));
                } else if (!isList || connection === 1) {
                    socket.send(data);
                }
            });
        });
        await page.goto(page.url().replace("dashboard", "edit"));
        for (const name of names) {
            await expect(page.getByLabel(name)).toBeChecked();
        }

        await connections[0].close();
        await expect(page.getByLabel(optionalName)).toHaveCount(0);
        await connections[1].close();
        await expect.poll(() => connections.length).toBe(3);
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        expect(storedNotifications("reconnected")).toEqual(names);
    });

    test("keeps a notification that was applied to all monitors when one is dragged into a group", async ({ page }) => {
        await page.goto("./add");
        await fillManualMonitor(page, "dragged");
        await save(page);
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("group");
        await page.getByTestId("friendly-name-input").fill("target group");
        await save(page);
        await page.goto("./settings/notifications");
        await addNotification(page, "Applied alerts", "Apply on all existing monitors");

        const list = page.getByTestId("monitor-list");
        await list.getByText("dragged").dragTo(list.getByText("target group"));
        await expect(list.getByText("dragged")).toBeHidden();
        // The list moves the monitor before the server has saved it.
        await expect.poll(() => storedGroup("dragged")).toEqual(["target group"]);
        expect(storedNotifications("dragged")).toEqual(["Applied alerts", defaultName]);
    });

    test("keeps a notification that was applied to all monitors while the form was open", async ({ page, context }) => {
        await page.goto("./add");
        await fillManualMonitor(page, "open form");
        await save(page);
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(page.getByLabel(defaultName)).toBeChecked();
        await page.getByLabel(defaultName).uncheck();
        await page.getByLabel(optionalName).check();
        await page.getByLabel(optionalName).uncheck();

        const otherTab = await context.newPage();
        await otherTab.goto("./settings/notifications");
        await addNotification(otherTab, "Applied alerts", "Apply on all existing monitors");
        await otherTab
            .locator(".notification-list li")
            .filter({ hasText: optionalName })
            .getByText("Edit", { exact: true })
            .click();
        const modal = otherTab.locator(".modal.show");
        await modal.locator(".form-check").filter({ hasText: "Apply on all" }).getByRole("checkbox").check();
        await modal.getByRole("button", { name: "Save" }).click();
        await expect(modal).toBeHidden();
        expect(storedNotifications("open form")).toEqual(["Applied alerts", defaultName, optionalName]);

        await expect(page.getByLabel("Applied alerts")).toBeChecked();
        await expect(page.getByLabel(defaultName)).not.toBeChecked();
        await expect(page.getByLabel(optionalName)).not.toBeChecked();
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        expect(storedNotifications("open form")).toEqual(["Applied alerts"]);
    });

    for (const form of ["Add", "Clone"]) {
        test(`selects the default notification of an account that logs in while ${form} is open`, async ({
            page,
            context,
        }) => {
            const connections: Array<WebSocketRoute> = [];
            await page.routeWebSocket(/./, (socket) => {
                connections.push(socket);
                socket.connectToServer();
            });
            await page.goto("./add");
            if (form === "Clone") {
                await fillManualMonitor(page, "source");
                await save(page);
                await openFromDetails(page, "Clone");
            } else {
                await page.getByTestId("monitor-type-select").selectOption("manual");
            }
            await expect(page.getByLabel(defaultName)).toBeChecked();

            await logInOtherAccount(context);
            await connections.at(-1)!.close();
            await expect(page.getByLabel(defaultName)).toHaveCount(0);
            await expect(page.getByLabel(otherName)).toBeChecked();

            await page.getByTestId("friendly-name-input").fill("after the change");
            await save(page);
            expect(storedNotifications("after the change")).toEqual([otherName]);
        });
    }

    for (const form of ["Add", "Clone"]) {
        test(`selects a notification that becomes a default while ${form} is open, like its new group`, async ({
            page,
            context,
        }) => {
            await openNewForm(page, form);
            await expect(page.getByLabel(optionalName)).not.toBeChecked();
            await chooseNewGroup(page, "new group");
            await page.getByTestId("friendly-name-input").fill("child");

            await setDefaultElsewhere(context, optionalName, true);
            await expect(page.getByLabel(optionalName)).toBeChecked();

            await save(page);
            expect(storedNotifications("child")).toEqual([defaultName, optionalName]);
            expect(storedNotifications("new group")).toEqual([defaultName, optionalName]);
        });
    }

    test("keeps the shown selection if a notification stops being a default while Add is open", async ({
        page,
        context,
    }) => {
        await openNewForm(page, "Add");
        await chooseNewGroup(page, "new group");
        await page.getByTestId("friendly-name-input").fill("child");

        await setDefaultElsewhere(context, defaultName, false);
        await expect(
            page.locator(".form-switch", { hasText: defaultName }).getByText("Default", { exact: true })
        ).toHaveCount(0);
        await expect(page.getByLabel(defaultName)).toBeChecked();

        await save(page);
        expect(storedNotifications("child")).toEqual([defaultName]);
        expect(storedNotifications("new group")).toEqual([]);
    });

    test("keeps a choice made after the account change over a reconnect", async ({ page, context }) => {
        const connections: Array<WebSocketRoute> = [];
        await page.routeWebSocket(/./, (socket) => {
            connections.push(socket);
            socket.connectToServer();
        });
        await page.goto("./add");
        await fillManualMonitor(page, "unticked");
        await expect(page.getByLabel(defaultName)).toBeChecked();

        await logInOtherAccount(context);
        await connections.at(-1)!.close();
        await page.getByLabel(otherName).uncheck();
        const before = connections.length;
        await connections.at(-1)!.close();
        await expect.poll(() => connections.length).toBeGreaterThan(before);
        await expect(page.getByLabel(otherName)).not.toBeChecked();

        await save(page);
        expect(storedNotifications("unticked")).toEqual([]);
    });

    test("says what to do when a selected notification is gone", async ({ page }) => {
        await page.goto("./add");
        await fillManualMonitor(page, "refused");
        await expect(page.getByLabel(defaultName)).toBeChecked();
        changeDatabase(`DELETE FROM notification WHERE name = '${defaultName}'`);
        await page.getByTestId("save-button").click();
        await expect(
            page.getByText("A selected notification no longer exists. Choose the notifications again and save.")
        ).toBeVisible();
    });
});
