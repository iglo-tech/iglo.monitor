import { expect, test } from "@playwright/test";
import type { ComponentPublicInstance } from "vue";
import type { Answer, AnsweredName, Requests } from "@/wire/events";
import { createManualMonitor, login, restoreSqliteSnapshot, selectAffectedMonitor } from "../util-test";

declare global {
    interface Window {
        __maintenanceSubmitCallback?: (reply: Answer<"editMaintenance">) => void;
    }
}

/** The element that Vue renders the app into, with the app that Vue keeps there. */
interface AppRoot extends HTMLElement {
    _vnode: { component: { proxy: ComponentPublicInstance } };
}

test.describe("Maintenance", () => {
    test.beforeEach(async () => {
        await restoreSqliteSnapshot();
    });

    test("creates, pauses, resumes, and deletes a manual maintenance window", async ({ page }) => {
        const monitorName = "Maintenance target";

        await page.goto("./dashboard");
        await login(page);
        await createManualMonitor(page, monitorName);

        await page.goto("./add-maintenance");
        await page.locator("#name").fill("Manual maintenance");
        await page.locator("#strategy").selectOption("manual");
        await selectAffectedMonitor(page, monitorName);
        await page.locator("#monitor-submit-btn").click();
        await page.waitForURL("/maintenance");

        await expect(page.getByText("Manual maintenance", { exact: true })).toBeVisible();
        await expect(page.getByText("Manual", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Pause this maintenance schedule" }).click();
        await page.getByRole("button", { name: "Yes" }).click();
        await expect(page.getByText("Inactive", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Resume this maintenance schedule" }).click();
        await expect(page.getByText("Under Maintenance", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Delete this maintenance schedule" }).click();
        await page.getByRole("button", { name: "Yes" }).click();
        await expect(page.getByText("No Maintenance", { exact: true })).toBeVisible();
    });

    test("renders the dynamic inputs for every supported strategy without page errors", async ({ page }) => {
        const pageErrors: Array<string> = [];
        const consoleErrors: Array<string> = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") {
                consoleErrors.push(message.text());
            }
        });

        await page.goto("./add-maintenance");
        await login(page);
        const strategy = page.locator("#strategy");

        await strategy.selectOption("manual");
        await expect(page.locator("#timezone")).toHaveCount(0);

        await strategy.selectOption("single");
        await expect(page.locator("input[type='datetime-local']")).toHaveCount(2);
        await expect(page.locator("#timezone")).toBeVisible();

        await strategy.selectOption("cron");
        await expect(page.locator("#cron")).toBeVisible();
        await expect(page.locator("#duration")).toBeVisible();

        await strategy.selectOption("recurring-interval");
        await expect(page.locator("#interval-day")).toBeVisible();
        await expect(page.getByText("Maintenance Time Window of a Day")).toBeVisible();

        await strategy.selectOption("recurring-weekday");
        await expect(page.locator("#weekday1")).toBeVisible();
        await page.locator("#weekday1").check();

        await strategy.selectOption("recurring-day-of-month");
        await expect(page.locator("#day31")).toBeVisible();
        await expect(page.locator("#lastDay1")).toBeVisible();
        await page.locator("#day31").check();
        await page.locator("#lastDay1").check();

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
    });

    test("ignores a delayed edit response after the reused route becomes add", async ({ page }) => {
        const pageErrors: Array<string> = [];
        const consoleErrors: Array<string> = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") {
                consoleErrors.push(message.text());
            }
        });

        const monitorName = "Stale submit target";
        await page.goto("./dashboard");
        await login(page);
        await createManualMonitor(page, monitorName);
        await page.goto("./add-maintenance");
        await page.locator("#name").fill("Stale submit");
        await page.locator("#strategy").selectOption("manual");
        await selectAffectedMonitor(page, monitorName);
        await page.locator("#monitor-submit-btn").click();
        await page.waitForURL("/maintenance");

        const row = page.locator(".item").filter({ hasText: "Stale submit" });
        await row.getByRole("link", { name: "Edit this maintenance schedule" }).click();
        await expect(page.locator(".multiselect__tag")).toHaveText(monitorName);
        await page.locator("#app").evaluate((app: AppRoot) => {
            const socket = app._vnode.component.proxy.appStore.getSocket();
            const request = socket.request.bind(socket);
            Object.assign(socket, {
                request: <Name extends AnsweredName>(event: Name, args: Requests[Name]["args"]) => {
                    if (event !== "editMaintenance") {
                        return request(event, args);
                    }
                    return new Promise((resolve) => {
                        window.__maintenanceSubmitCallback = (reply) => resolve({ reply });
                    });
                },
            });
        });
        await page.locator("#monitor-submit-btn").click();
        await expect.poll(() => page.evaluate(() => typeof window.__maintenanceSubmitCallback)).toBe("function");
        await page
            .locator("#app")
            .evaluate((app: AppRoot) => app._vnode.component.proxy.$router.push("/add-maintenance"));
        await page.waitForURL("/add-maintenance");
        await expect(page.locator("#monitor-submit-btn")).toBeEnabled();
        await expect(page.locator(".multiselect__tag")).toHaveCount(0);
        await page.evaluate(() => {
            const reply = window.__maintenanceSubmitCallback;
            if (!reply) {
                throw new Error("The page no longer holds the edit request.");
            }
            reply({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                maintenanceID: 1,
            });
        });
        await page.waitForTimeout(250);
        await expect(page).toHaveURL(/\/add-maintenance$/);
        await expect(page.locator("#monitor-submit-btn")).toBeEnabled();
        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
    });

    test("shows why a maintenance does not run", async ({ page }) => {
        const monitorName = "Start error target";
        await page.goto("./dashboard");
        await login(page);
        await createManualMonitor(page, monitorName);
        await page.goto("./add-maintenance");
        await page.locator("#name").fill("Refused pattern");
        // Without a schedule the row looks the same at any time, and no start or end sends a new list, which would
        // replace the reason that this test puts into the page.
        await page.locator("#strategy").selectOption("manual");
        await selectAffectedMonitor(page, monitorName);
        await page.locator("#monitor-submit-btn").click();
        await page.waitForURL("/maintenance");

        const row = page.locator(".item").filter({ hasText: "Refused pattern" });
        await expect(row).toBeVisible();
        await expect(row.locator(".start-error")).toHaveCount(0);
        // The server only refuses a pattern that is stored already, so the page gets the reason here.
        await page.locator("#app").evaluate((app: AppRoot) => {
            const { appStore } = app._vnode.component.proxy;
            Object.values(appStore.maintenanceList)[0].startError = "CronPattern: refused";
        });
        await expect(row.locator(".start-error")).toHaveText("This maintenance does not run: CronPattern: refused");

        await page.setViewportSize({ width: 390, height: 844 });
        // The page switches to the phone layout only after it has handled the resize.
        await expect(page.locator(".bottom-nav")).toBeVisible();
        await page.locator("#app").evaluate((app: AppRoot) => {
            const { appStore } = app._vnode.component.proxy;
            Object.values(appStore.maintenanceList)[0].startError = `CronPattern: ${"1,".repeat(100)}5L`;
        });
        await expect(row.locator(".start-error")).toContainText("1,5L");
        const [scrollWidth, clientWidth] = await page.evaluate(() => {
            const { scrollWidth: content, clientWidth: visible } = document.documentElement;
            return [content, visible];
        });
        expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    });

    test.describe("in a browser in another timezone than the maintenance", () => {
        test.use({ timezoneId: "Europe/Warsaw" });

        test("lists a window in the timezone of the maintenance", async ({ page }) => {
            const monitorName = "Timezone target";
            await page.goto("./dashboard");
            await login(page);
            await createManualMonitor(page, monitorName);

            await page.goto("./add-maintenance");
            await page.locator("#name").fill("Tokyo window");
            await page.locator("#strategy").selectOption("cron");
            await page.locator("#cron").fill("30 22 * * *");
            await page.locator("#duration").fill("60");
            await page.locator("#timezone").selectOption("Asia/Tokyo");
            const dateRange = page.locator("input[type='datetime-local']");
            await dateRange.first().fill("");
            await dateRange.last().fill("");
            await selectAffectedMonitor(page, monitorName);
            await page.locator("#monitor-submit-btn").click();
            await page.waitForURL("/maintenance");

            const slots = page.locator(".item").filter({ hasText: "Tokyo window" }).locator(".timeslot");
            await expect(slots.first()).toHaveText(/^\s*[\d-]+ 22:30\s*-\s*[\d-]+ 23:30\s*$/);
            await expect(slots.last()).toHaveText(/^\s*UTC\+09:00\s+Asia\/Tokyo\s*$/);
        });
    });

    test("saves, reloads, edits, and deletes every supported strategy", async ({ page }) => {
        const monitorName = "Maintenance lifecycle target";
        await page.goto("./dashboard");
        await login(page);
        await createManualMonitor(page, monitorName);

        const pageErrors: Array<string> = [];
        const consoleErrors: Array<string> = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") {
                consoleErrors.push(message.text());
            }
        });

        const schedules: Array<[strategy: string, configure: () => Promise<void>]> = [
            ["manual", async () => {}],
            ["single", async () => {}],
            ["cron", async () => {}],
            ["recurring-interval", async () => {}],
            ["recurring-weekday", async () => page.locator("#weekday1").check()],
            ["recurring-day-of-month", async () => page.locator("#day31").check()],
        ];

        for (const [index, [strategy, configure]] of schedules.entries()) {
            const title = `Lifecycle ${strategy}`;
            const updatedTitle = `${title} edited`;
            await page.goto("./add-maintenance");
            await page.locator("#name").fill(title);
            await page.locator("#strategy").selectOption(strategy);
            await configure();
            if (index === 0) {
                await page.locator("#monitor-submit-btn").click();
                await expect(page).toHaveURL("/add-maintenance");
                await expect(page.locator("#name")).toHaveValue(title);
            }
            await selectAffectedMonitor(page, monitorName);
            await page.locator("#monitor-submit-btn").click();
            await page.waitForURL("/maintenance");
            await page.reload();
            await expect(page.getByText(title, { exact: true })).toBeVisible();

            const row = page.locator(".item").filter({ hasText: title });
            await row.getByRole("link", { name: "Edit this maintenance schedule" }).click();
            await expect(page.locator("#name")).toHaveValue(title);
            await expect(page.locator("#strategy")).toHaveValue(strategy);
            await page.locator("#name").fill(updatedTitle);
            await page.locator("#monitor-submit-btn").click();
            await page.waitForURL("/maintenance");
            await expect(page.getByText(updatedTitle, { exact: true })).toBeVisible();
            let updatedRow = page.locator(".item").filter({ hasText: updatedTitle });
            await updatedRow.getByRole("link", { name: "Edit this maintenance schedule" }).click();
            await expect(page.locator("#name")).toHaveValue(updatedTitle);
            await expect(page.locator("#strategy")).toHaveValue(strategy);
            await page.goto("./maintenance");
            updatedRow = page.locator(".item").filter({ hasText: updatedTitle });
            await updatedRow.getByRole("button", { name: "Delete this maintenance schedule" }).click();
            await page.getByRole("button", { name: "Yes" }).click();
            await expect(page.getByText(updatedTitle, { exact: true })).toHaveCount(0);
        }

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
    });
});
