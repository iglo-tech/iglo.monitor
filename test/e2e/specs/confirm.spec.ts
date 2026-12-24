import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createManualMonitor, login, restoreSqliteSnapshot } from "../util-test";

let errors: Array<string> = [];
let pauses = 0;

test.beforeEach(async ({ page }) => {
    errors = [];
    pauses = 0;
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => {
            if (payload.includes('"pauseMonitor"')) {
                pauses++;
            }
        });
    });
    expect((await restoreSqliteSnapshot()).ok).toBe(true);
    await page.goto("./dashboard");
    await login(page);
});

/** A long fade, so that the steps below are certain to fall into it. A new page load ends it. */
const slowFade = (page: Page) =>
    page.addStyleTag({
        content:
            ".modal.fade, .modal.fade .modal-dialog, .modal-backdrop.fade { transition-duration: 0.7s !important; }",
    });

const pauseButton = (page: Page) => page.getByRole("button", { name: "Pause", exact: true });
const resumeButton = (page: Page) => page.getByRole("button", { name: "Resume", exact: true });
const question = (page: Page) => page.getByRole("dialog").filter({ hasText: "Are you sure" });

type Step = "ask" | "yes" | "no" | "close" | "beside" | "escape" | "leave";

/** Clicks one after the other in the same task, without the wait of Playwright for a dialog that has stopped moving. */
const clickAtOnce = (page: Page, ...steps: Array<Step>) =>
    page.evaluate((names) => {
        // The list of monitors comes first in the page and has the same question.
        const element = Array.from(document.querySelectorAll<HTMLElement>(".modal"))
            .filter((modal) => modal.textContent.includes("Are you sure want to pause?"))
            .at(-1)!;
        const buttons = {
            ask: Array.from(document.querySelectorAll("button")).find(
                (button) => button.textContent.trim() === "Pause"
            )!,
            yes: element.querySelector<HTMLElement>(".btn-primary")!,
            no: element.querySelector<HTMLElement>(".btn-secondary")!,
            close: element.querySelector<HTMLElement>(".btn-close")!,
            beside: element,
            leave: document.querySelector<HTMLElement>('a[href="/dashboard"]')!,
        };
        for (const name of names) {
            if (name === "escape") {
                element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            } else {
                buttons[name].click();
            }
        }
    }, steps);

async function expectClosed(page: Page) {
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await expect(page.locator(".modal.show")).toHaveCount(0);
}

test("a confirmed action runs also if the page changes right after the click", async ({ page }) => {
    await createManualMonitor(page, "Confirmed");
    const monitorUrl = page.url();
    await slowFade(page);
    await pauseButton(page).click();
    await expect(question(page)).toBeFocused();
    await clickAtOnce(page, "yes", "leave");
    await page.waitForURL("**/dashboard");

    await expectClosed(page);
    await page.goto(monitorUrl);
    await expect(resumeButton(page)).toBeVisible();
    expect(pauses).toBe(1);
    expect(errors).toEqual([]);
});

test("a confirmed action runs once, however often Yes is clicked", async ({ page }) => {
    await createManualMonitor(page, "Confirmed");
    await slowFade(page);
    await pauseButton(page).click();
    await expect(question(page)).toBeFocused();
    await clickAtOnce(page, "yes", "yes");
    // The dialog is still fading out.
    await clickAtOnce(page, "yes", "no");
    await expectClosed(page);
    await expect(resumeButton(page)).toBeVisible();
    expect(pauses).toBe(1);

    // The next question counts again, also when it is answered while it opens.
    await resumeButton(page).click();
    await expect(pauseButton(page)).toBeVisible();
    await clickAtOnce(page, "ask", "yes", "yes");
    await expect(resumeButton(page)).toBeVisible();
    await expectClosed(page);
    expect(pauses).toBe(2);
    expect(errors).toEqual([]);
});

test("a question that is not confirmed never runs the action", async ({ page }) => {
    await createManualMonitor(page, "Not confirmed");
    await slowFade(page);
    for (const answer of ["no", "close", "beside", "escape"] as const) {
        await pauseButton(page).click();
        await expect(question(page)).toBeFocused();
        // The second click lands on Yes while the dialog fades out.
        await clickAtOnce(page, answer, "yes");
        await expectClosed(page);
    }
    // The same while it opens.
    for (const answer of ["no", "close", "escape"] as const) {
        await clickAtOnce(page, "ask", answer, "yes");
        await expectClosed(page);
    }

    // The confirmed one is the only one that the server gets.
    await pauseButton(page).click();
    await question(page).getByRole("button", { name: "Yes" }).click();
    await expect(resumeButton(page)).toBeVisible();
    expect(pauses).toBe(1);
    expect(errors).toEqual([]);
});

test("Tab stays in a dialog after a question on top of it closes", async ({ page }) => {
    await page.goto("./settings/tags");
    await page.getByRole("button", { name: "Add New Tag" }).click();
    const tag = page.locator(".modal", { has: page.locator("#tag-name") });
    await tag.locator("#tag-name").fill("Production");
    await tag.getByRole("combobox").first().click();
    await tag.getByRole("option", { name: "Orange" }).click();
    await tag.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await page.locator(".tags-list-row").click();

    const first = tag.getByRole("button", { name: "Close" });
    const last = tag.getByRole("button", { name: "Save" });
    await slowFade(page);
    for (const key of ["No", "Escape"]) {
        await tag.getByRole("button", { name: "Delete" }).click();
        await expect(question(page)).toBeFocused();
        if (key === "Escape") {
            await page.keyboard.press("Escape");
        } else {
            await question(page).getByRole("button", { name: key }).click();
        }
        // Already while the question fades out.
        await expect(tag).toBeFocused();
        await page.keyboard.press("Tab");
        await expect(first).toBeFocused();
        await expect(page.locator(".modal-backdrop")).toHaveCount(1);
        await page.keyboard.press("Shift+Tab");
        await expect(last).toBeFocused();
        // The dialog can be the last thing in the page, and then the first Tab leaves for the browser itself.
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await expect(tag.locator(":focus")).toHaveCount(1);
    }
    expect(errors).toEqual([]);
});
