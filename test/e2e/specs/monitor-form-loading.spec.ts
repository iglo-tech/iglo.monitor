import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { login, openFromDetails, restoreSqliteSnapshot } from "../util-test";

/** Holds back every request for a saved monitor until it is sent by hand. */
async function holdSavedMonitor(page: Page) {
    const held: Array<() => void> = [];
    const sent: Array<string> = [];
    const sockets: Array<{ close: () => Promise<void> }> = [];
    let holding = false;
    await page.routeWebSocket(/\/ws$/, (socket) => {
        const server = socket.connectToServer();
        sockets.push(socket);
        socket.onMessage((message) => {
            const { event } = JSON.parse(String(message));
            sent.push(event);
            if (holding && event === "getMonitor") {
                held.push(() => server.send(message));
            } else {
                server.send(message);
            }
        });
    });
    return {
        held,
        sent,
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
            const editor = page.locator("[aria-busy] > div");
            const interval = page.locator("#interval");
            const status = page.getByRole("status");

            await openFromDetails(page, form);
            const sentBefore = requests.sent.length;
            await expect(editor).toHaveAttribute("inert", "");
            await expect(editor.locator("..")).toHaveAttribute("aria-busy", "true");
            await expect(status).toHaveText("Loading...");
            await expect(editor).toHaveClass(/opacity-75/);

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

            const save = page.getByTestId("save-button");
            await save.focus();
            await expect(outside).toBeFocused();
            await save.click({ force: true });
            await page.keyboard.press("Enter");
            await interval.click({ force: true });
            await page.keyboard.press("Enter");
            expect(requests.sent.slice(sentBefore)).not.toContain("add");
            expect(requests.sent.slice(sentBefore)).not.toContain("editMonitor");
            await outside.focus();

            await requests.answer();

            await expect(interval).toHaveValue("60");
            await expect(page.locator("#retry-interval")).toHaveValue("30");
            await expect(editor).not.toHaveAttribute("inert");
            await expect(editor.locator("..")).toHaveAttribute("aria-busy", "false");
            await expect(editor).not.toHaveClass(/opacity-75/);
            await expect(status).toHaveText("");
            await expect(outside).toBeFocused();
        });
    }

    test("is locked at once, and dimmed only when the answer takes long", async ({ page }) => {
        const editor = page.locator("[aria-busy] > div");
        await page.clock.install();
        await page.reload();
        await expect(page.getByRole("link", { name: "Edit", exact: true })).toBeVisible();
        // The paused clock would stop the page in the middle of sliding in.
        await expect(page.locator(".slide-fade-enter-active")).toHaveCount(0);
        await page.clock.pauseAt(Date.now() + 60_000);

        await openFromDetails(page, "Edit");
        await page.clock.runFor(300);
        await expect(editor).toHaveAttribute("inert", "");
        await expect(editor).not.toHaveClass(/opacity-75/);

        await page.clock.runFor(300);
        await expect(editor).toHaveClass(/opacity-75/);
    });

    test("asks again when the connection is lost while it waits", async ({ page }) => {
        await openFromDetails(page, "Edit");
        await expect.poll(() => requests.held.length).toBe(1);

        await requests.sockets.at(-1)?.close();

        await expect.poll(() => requests.held.length, { timeout: 15_000 }).toBe(2);
        requests.held.splice(0, 1);
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");
        await expect(page.locator("[aria-busy] > div")).not.toHaveAttribute("inert");
    });

    test("stays usable while the monitor is loaded again after a save", async ({ page }) => {
        const editor = page.locator("[aria-busy] > div");
        await openFromDetails(page, "Edit");
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");

        await page.getByTestId("save-button").click();

        await expect.poll(() => requests.held.length).toBe(1);
        await expect(editor).not.toHaveAttribute("inert");
    });

    // The reload after a save does not lock the form, so the question can be open when the monitor turns out to be gone.
    test("closes the low interval question when the reload after a save finds no monitor", async ({
        page,
        context,
    }) => {
        await openFromDetails(page, "Edit");
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");
        await page.getByTestId("save-button").click();
        await expect.poll(() => requests.held.length).toBe(1);

        await page.locator("#interval").fill("5");
        await page.getByTestId("save-button").click();
        const question = page.getByRole("button", { name: "Confirm" });
        await expect(question).toBeVisible();

        const other = await context.newPage();
        await other.goto("./dashboard/1");
        await other.getByRole("button", { name: "Delete" }).click();
        await other.getByRole("button", { name: "Yes" }).click();
        await other.waitForURL("**/dashboard");
        const saves = requests.sent.filter((event) => event === "editMonitor").length;

        await requests.answer();

        await expect(page.getByText("Monitor not found.")).toBeVisible();
        await expect(question).toBeHidden();
        await expect(page.locator(".modal-backdrop")).toHaveCount(0);
        await expect(page.locator("body")).not.toHaveClass(/modal-open/);
        expect(requests.sent.filter((event) => event === "editMonitor")).toHaveLength(saves);
    });

    test("locks again when Clone is visited a second time", async ({ page }) => {
        const editor = page.locator("[aria-busy] > div");
        await openFromDetails(page, "Clone");
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");

        await page.getByRole("link", { name: "Add New Monitor" }).click();
        await expect(editor).not.toHaveAttribute("inert");
        await page.goBack();

        await expect.poll(() => requests.held.length).toBe(1);
        await expect(editor).toHaveAttribute("inert", "");
        await requests.answer();
        await expect(page.locator("#interval")).toHaveValue("60");
        await expect(editor).not.toHaveAttribute("inert");
    });
});
