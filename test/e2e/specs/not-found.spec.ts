import { expect, test } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

test.describe("Pages of something that does not exist", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./add");
        await expect(page.getByPlaceholder("Username").or(page.getByTestId("monitor-type-select"))).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }
    });

    for (const { path, message } of [
        { path: "./edit/999999", message: "Monitor not found." },
        { path: "./clone/999999", message: "Monitor not found." },
        { path: "./maintenance/edit/999999", message: "Maintenance not found" },
        { path: "./maintenance/clone/999999", message: "Maintenance not found" },
        { path: "./dashboard/999999", message: "Monitor not found." },
    ]) {
        test(`${path} says so and offers no form`, async ({ page }) => {
            const errors: Array<string> = [];
            page.on("pageerror", (error) => errors.push(error.message));

            await page.goto(path);

            await expect(page.getByRole("alert")).toHaveText(message);
            await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
            expect(errors).toEqual([]);
        });
    }

    test("does not say that a monitor is missing before the monitor list has arrived", async ({ page }) => {
        const held: Array<() => void> = [];
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            server.onMessage((message) => {
                if (JSON.parse(String(message)).event === "monitorList") {
                    held.push(() => socket.send(message));
                } else {
                    socket.send(message);
                }
            });
        });
        await page.goto("./dashboard/999999");
        await expect.poll(() => held.length).toBe(1);
        const message = page.getByText("Monitor not found.");
        await expect(message).toHaveCount(0);

        held[0]?.();
        await expect(message).toBeVisible();
    });

    test("shows the form again after leaving the message", async ({ page }) => {
        await page.goto("./edit/999999");
        await expect(page.getByRole("alert")).toHaveText("Monitor not found.");

        await page.getByRole("link", { name: "Add New Monitor" }).click();

        await expect(page.getByTestId("monitor-type-select")).toBeVisible();
        await expect(page.getByRole("alert")).toHaveCount(0);
    });
});
