import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createManualMonitor, login, restoreSqliteSnapshot, openFromDetails } from "../util-test";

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

type Step = "open" | "confirm" | "cancel" | "beside" | "escape" | "press escape" | "leave";

/** Clicks without the wait of Playwright for a dialog that has stopped moving. */
const clickAtOnce = (page: Page, ...steps: Array<Step>) =>
    page.evaluate((names) => {
        const input = document.querySelector<HTMLInputElement>("#draftGroupName")!;
        const element = input.closest<HTMLElement>(".modal")!;
        const buttons = {
            open: document.querySelector("#monitorGroupSelector")!.closest(".input-group")!.querySelector("button")!,
            confirm: element.querySelector<HTMLElement>(".btn-primary")!,
            cancel: element.querySelector<HTMLElement>(".btn-secondary")!,
            beside: element,
            leave: document.querySelector<HTMLElement>('a[href="/dashboard"]')!,
        };
        for (const name of names) {
            if (name === "escape") {
                element.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            } else if (name === "press escape") {
                // A real key goes to whatever has the focus.
                document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            } else {
                buttons[name].click();
            }
        }
    }, steps);

/** Counts how often a dialog has finished to open. */
async function countOpened(page: Page) {
    const opened = await page.evaluateHandle(() => {
        const count = { value: 0 };
        document.addEventListener("shown.bs.modal", () => count.value++);
        return count;
    });
    return () => opened.evaluate(({ value }) => value);
}

async function expectClosed(page: Page) {
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await expect(page.locator(".modal.show")).toHaveCount(0);
    await expect(page.locator("body")).not.toHaveClass(/modal-open/);
    await expect(page.locator("body")).not.toHaveAttribute("style", /overflow|padding/);
    // Whatever the fade had left to do has happened by now.
    await page.waitForTimeout(1500);
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    // Bootstrap moves a dialog here that has lost its place in the page.
    await expect(page.locator("body > .modal")).toHaveCount(0);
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

async function expectOpen(page: Page) {
    await expect(dialog(page)).toBeVisible();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    await expect(page.locator("body")).toHaveClass(/modal-open/);
}

test("the last request during a fade counts", async ({ page }) => {
    const opened = await countOpened(page);
    await clickAtOnce(page, "open", "cancel", "open");
    await expect.poll(opened).toBe(1);
    await expectOpen(page);

    // It is fading out now.
    await clickAtOnce(page, "cancel", "open");
    await expect.poll(opened).toBe(2);
    await expectOpen(page);

    await clickAtOnce(page, "cancel", "open", "cancel");
    await expectClosed(page);

    await clickAtOnce(page, "open", "escape");
    await expectClosed(page);
});

test("Escape closes a dialog that is opening and does not have the focus yet", async ({ page }) => {
    await clickAtOnce(page, "open", "press escape");
    await expectClosed(page);

    await clickAtOnce(page, "open");
    await expect(dialog(page)).toBeFocused();
    await clickAtOnce(page, "press escape");
    await expectClosed(page);
});

test("Escape closes the question that is opening, not the dialog below it", async ({ page }) => {
    await page.goto("./settings/tags");
    await page.getByRole("button", { name: "Add New Tag" }).click();
    const tag = page.locator(".modal", { has: page.locator("#tag-name") });
    await tag.locator("#tag-name").fill("Production");
    await tag.getByRole("combobox").first().click();
    await tag.getByRole("option", { name: "Orange" }).click();
    await tag.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await page.locator(".tags-list-row").click();
    await expect(tag.getByRole("button", { name: "Delete" })).toBeVisible();
    await tag.getByRole("button", { name: "Delete" }).click({ trial: true });

    await tag.getByRole("button", { name: "Delete" }).evaluate((button: HTMLButtonElement) => {
        button.focus();
        button.click();
        button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await page.waitForTimeout(1500);
    await expect(page.getByRole("dialog").filter({ hasText: "Are you sure" })).toHaveCount(0);
    await expect(tag).toBeVisible();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
});

test("a second click beside a dialog that is opening leaves it open", async ({ page }) => {
    const opened = await countOpened(page);
    await clickAtOnce(page, "open", "beside");
    await expect.poll(opened).toBe(1);
    // A remembered click would start to close it now.
    await page.waitForTimeout(1500);
    await expectOpen(page);

    await clickAtOnce(page, "beside");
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
    await expect(dialog(page)).toBeFocused({ timeout: 3000 });
    await clickAtOnce(page, "cancel");
    await expect(page.locator("#draftGroupName")).toBeHidden({ timeout: 3000 });
    await expectClosed(page);
});

test("leaving the page right after a confirmation leaves nothing behind", async ({ page }) => {
    await page.goto("./dashboard");
    await createManualMonitor(page, "Confirmed at once");
    await page.getByRole("button", { name: "Pause" }).click({ trial: true });
    await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll("button"));
        buttons.find((button) => button.textContent.includes("Pause"))!.click();
        // The list of monitors comes first in the page and has the same question.
        const questions = Array.from(document.querySelectorAll<HTMLElement>(".modal")).filter((modal) =>
            modal.textContent.includes("Are you sure want to pause?")
        );
        questions.at(-1)!.querySelector<HTMLElement>(".btn-primary")!.click();
        document.querySelector<HTMLElement>('a[href="/dashboard"]')!.click();
    });
    await page.waitForURL("**/dashboard");
    await expectClosed(page);
});

test("the page stays locked while another dialog is open", async ({ page }) => {
    const expectLocked = async () => {
        await expect(page.locator("body")).toHaveClass(/modal-open/);
        await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
    };

    // The dialog of a proxy closes while its question opens.
    await page.goto("./settings/proxies");
    await page.getByRole("button", { name: "Set Up Proxy" }).click();
    const proxy = page.locator(".modal", { has: page.locator("#proxy-host") });
    await proxy.locator("#proxy-host").fill("127.0.0.1");
    await proxy.getByPlaceholder("Port").fill("8080");
    await proxy.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await openFromDetails(page, "Edit");
    await proxy.getByRole("button", { name: "Delete" }).click();
    const question = page.getByRole("dialog").filter({ hasText: "Are you sure" });
    await expect(question).toBeFocused();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    await expectLocked();
    await question.getByRole("button", { name: "No" }).click();
    await expectClosed(page);

    // The dialog of a tag stays open below its question.
    await page.goto("./settings/tags");
    await page.getByRole("button", { name: "Add New Tag" }).click();
    const tag = page.locator(".modal", { has: page.locator("#tag-name") });
    await tag.locator("#tag-name").fill("Production");
    await tag.getByRole("combobox").first().click();
    await tag.getByRole("option", { name: "Orange" }).click();
    await tag.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await page.locator(".tags-list-row").click();
    await tag.getByRole("button", { name: "Delete" }).click();
    await question.getByRole("button", { name: "No" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    await expectLocked();

    await tag.getByRole("button", { name: "Delete" }).click();
    await expect(question).toBeFocused();
    await page.locator('a[href="/dashboard"]').first().dispatchEvent("click");
    await page.waitForURL("**/dashboard");
    await expectClosed(page);
});
