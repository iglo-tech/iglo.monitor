import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

let errors: Array<string> = [];

test.beforeEach(async ({ page }) => {
    errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    expect((await restoreSqliteSnapshot()).ok).toBe(true);
    await page.goto("./add");
    await login(page);
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await expect(page.locator("#monitorGroupSelector")).toBeVisible();
    // A long fade, so that every step below is certain to fall into it. Reduced motion still turns it off.
    await page.addStyleTag({
        content: `@media (prefers-reduced-motion: no-preference) {
            .modal.fade, .modal.fade .modal-dialog, .modal-backdrop.fade { transition-duration: 0.7s !important; }
        }`,
    });
});

/** Clicks without the wait of Playwright for a dialog that has stopped moving. Returns the state right after it. */
const clickAtOnce = (page: Page, ...steps: Array<"open" | "confirm" | "cancel" | "leave">) =>
    page.evaluate((names) => {
        const input = document.querySelector<HTMLInputElement>("#draftGroupName")!;
        const dialog = input.closest<HTMLElement>(".modal")!;
        const buttons = {
            open: document.querySelector("#monitorGroupSelector")!.closest(".input-group")!.querySelector("button")!,
            confirm: dialog.querySelector<HTMLElement>(".btn-primary")!,
            cancel: dialog.querySelector<HTMLElement>(".btn-secondary")!,
            leave: document.querySelector<HTMLElement>('a[href="/dashboard"]')!,
        };
        for (const name of names) {
            buttons[name].click();
        }
    }, steps);

async function expectClosed(page: Page) {
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await expect(page.locator(".modal.show")).toHaveCount(0);
    await expect(page.locator("body")).not.toHaveClass(/modal-open/);
    await expect(page.locator("body")).not.toHaveAttribute("style", /overflow|padding/);
    // Whatever the fade had left to do has happened by now.
    await page.waitForTimeout(1500);
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    expect(errors).toEqual([]);
}

const dialog = (page: Page) => page.getByRole("dialog").filter({ hasText: "New Group" });

test("a dialog that is confirmed at once closes and keeps the choice", async ({ page }) => {
    await page.locator("#draftGroupName").evaluate((input: HTMLInputElement) => {
        input.value = "Production";
        input.dispatchEvent(new Event("input"));
    });
    await clickAtOnce(page, "open", "confirm");

    await expectClosed(page);
    await expect(page.locator("#monitorGroupSelector").locator("..")).toContainText("Production");
    await expect(page.locator("#draftGroupName")).toBeHidden();
});

test("the last request during a fade counts", async ({ page }) => {
    await clickAtOnce(page, "open", "cancel", "open");
    await page.waitForTimeout(2500);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);

    // It is fading out now.
    await clickAtOnce(page, "cancel", "open");
    await page.waitForTimeout(2500);
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    await expect(page.locator("body")).toHaveClass(/modal-open/);

    await clickAtOnce(page, "cancel", "open", "cancel");
    await expectClosed(page);
});

test("leaving the page while a dialog opens or closes leaves nothing behind", async ({ page }) => {
    await clickAtOnce(page, "open", "leave");
    await page.waitForURL("**/dashboard");
    await expectClosed(page);

    await page.getByRole("link", { name: "Add New Monitor" }).click();
    await expect(page.locator("#monitorGroupSelector")).toBeVisible();
    await clickAtOnce(page, "open");
    await expect(dialog(page)).toBeFocused();
    await clickAtOnce(page, "cancel", "leave");
    await page.waitForURL("**/dashboard");
    await expectClosed(page);
});

test("without a fade a dialog opens and closes at once", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await clickAtOnce(page, "open");
    await expect(dialog(page)).toBeFocused({ timeout: 500 });
    await clickAtOnce(page, "cancel");
    await expect(page.locator("#draftGroupName")).toBeHidden({ timeout: 500 });
    await expectClosed(page);
});
