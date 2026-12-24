import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

/** Holds back every request for a saved monitor until it is sent by hand. */
async function holdSavedMonitor(page: Page) {
    const held: Array<() => void> = [];
    const sockets: Array<{ close: () => Promise<void> }> = [];
    let holding = false;
    await page.routeWebSocket(/\/ws$/, (socket) => {
        const server = socket.connectToServer();
        sockets.push(socket);
        socket.onMessage((message) => {
            if (holding && JSON.parse(String(message)).event === "getMonitor") {
                held.push(() => server.send(message));
            } else {
                server.send(message);
            }
        });
    });
    return {
        held,
        sockets,
        hold: () => {
            holding = true;
        },
        answer: async () => {
            await expect.poll(() => held.length).toBeGreaterThan(0);
            for (const send of held.splice(0)) {
                send();
            }
        },
    };
}

test.describe("A form that waits for the saved monitor", () => {
    let requests: Awaited<ReturnType<typeof holdSavedMonitor>>;

    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        requests = await holdSavedMonitor(page);
        await page.goto("./add");
        await expect(page.getByPlaceholder("Username").or(page.getByTestId("monitor-type-select"))).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("url-input").fill("http://127.0.0.1:9");
        await page.locator("#interval").fill("60");
        await page.locator("#maxRetries").fill("1");
        await page.locator("#retry-interval").fill("30");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");
        requests.hold();
    });

    for (const form of ["Edit", "Clone"]) {
        test(`takes no input on ${form}, and keeps the focus when the monitor arrives`, async ({ page }) => {
            const editor = page.locator("form", { has: page.getByTestId("save-button") });
            const interval = page.locator("#interval");
            const status = page.getByRole("status");

            await page.getByRole("link", { name: form, exact: true }).click();
            await expect(editor).toHaveAttribute("inert", "");
            await expect(editor.locator("..")).toHaveAttribute("aria-busy", "true");
            await expect(status).toHaveText("Loading...");
            await expect(editor).toHaveClass(/opacity-50/);

            await interval.click({ force: true });
            await page.keyboard.type("30");
            await expect(interval).toHaveValue("");

            const outside = page.getByRole("link", { name: "Add New Monitor" });
            await outside.focus();
            for (let presses = 0; presses < 15; presses++) {
                await page.keyboard.press("Tab");
                expect(await editor.evaluate((element) => element.contains(document.activeElement))).toBe(false);
            }
            await outside.focus();

            await requests.answer();

            await expect(interval).toHaveValue("60");
            await expect(page.locator("#retry-interval")).toHaveValue("30");
            await expect(editor).not.toHaveAttribute("inert");
            await expect(editor.locator("..")).toHaveAttribute("aria-busy", "false");
            await expect(editor).not.toHaveClass(/opacity-50/);
            await expect(status).toHaveText("");
            await expect(outside).toBeFocused();
        });
    }

    test("is locked at once, and dimmed only when the answer takes long", async ({ page }) => {
        const editor = page.locator("form", { has: page.getByTestId("save-button") });
        await page.clock.install();
        await page.reload();
        await expect(page.getByRole("link", { name: "Edit", exact: true })).toBeVisible();
        await page.clock.pauseAt(Date.now() + 60_000);

        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await page.clock.runFor(300);
        await expect(editor).toHaveAttribute("inert", "");
        await expect(editor).not.toHaveClass(/opacity-50/);

        await page.clock.runFor(300);
        await expect(editor).toHaveClass(/opacity-50/);
    });

    test("asks again when the connection is lost while it waits", async ({ page }) => {
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect.poll(() => requests.held.length).toBe(1);

        await requests.sockets.at(-1)?.close();

        await expect.poll(() => requests.held.length, { timeout: 15_000 }).toBe(2);
        requests.held.splice(0, 1);
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");
        await expect(page.locator("form", { has: page.getByTestId("save-button") })).not.toHaveAttribute("inert");
    });

    test("stays usable while the monitor is loaded again after a save", async ({ page }) => {
        const editor = page.locator("form", { has: page.getByTestId("save-button") });
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");

        await page.getByTestId("save-button").click();

        await expect.poll(() => requests.held.length).toBe(1);
        await expect(editor).not.toHaveAttribute("inert");
    });
});
