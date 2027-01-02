import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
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

type Step = "open" | "confirm" | "cancel" | "beside" | "escape" | "leave";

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

type PressOptions = Pick<KeyboardEventInit, "repeat" | "isComposing"> & { isBefore?: boolean };

/** Presses Escape where the focus is, at once after the click on a button that opens a dialog, or before it. */
const pressEscape = (button: Locator, { isBefore = false, ...init }: PressOptions = {}) =>
    button.evaluate(
        (element: HTMLElement, [before, options]) => {
            const press = () => {
                const event = new KeyboardEvent("keydown", {
                    key: "Escape",
                    bubbles: true,
                    cancelable: true,
                    ...options,
                });
                document.activeElement!.dispatchEvent(event);
            };
            if (before) {
                press();
            }
            element.click();
            if (!before) {
                press();
            }
        },
        [isBefore, init] as const
    );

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

const addGroup = (page: Page) =>
    page.locator(".input-group", { has: page.locator("#monitorGroupSelector") }).locator("button");

test("Escape closes a dialog that is still opening", async ({ page }) => {
    const opened = await countOpened(page);
    await pressEscape(addGroup(page));
    await expect.poll(opened).toBe(1);
    await expectClosed(page);
});

test("Escape leaves a dialog open that did not get it as a new key press", async ({ page }) => {
    const opened = await countOpened(page);
    let count = 0;
    const expectStaysOpen = async (options: Parameters<typeof pressEscape>[1]) => {
        await pressEscape(addGroup(page), options);
        await expect.poll(opened).toBe(++count);
        // A remembered key would start to close it now.
        await page.waitForTimeout(1500);
        await expectOpen(page);
        await clickAtOnce(page, "cancel");
        await expectClosed(page);
    };
    await expectStaysOpen({ isBefore: true });
    await expectStaysOpen({ repeat: true });
    await expectStaysOpen({ isComposing: true });
    await page.evaluate(() => {
        window.addEventListener("keydown", (event) => event.preventDefault(), { capture: true });
    });
    await expectStaysOpen({});
});

test("Escape outside a dialog that has opened stays with Bootstrap, which ignores it", async ({ page }) => {
    await clickAtOnce(page, "open");
    await expect(dialog(page)).toBeFocused();
    await page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    await page.waitForTimeout(1500);
    await expectOpen(page);
});

test("Escape leaves a dialog open that does not close with the keyboard", async ({ page }) => {
    const opened = await countOpened(page);
    await pressEscape(page.getByTestId("add-tag-button"));
    await expect.poll(opened).toBe(1);
    await page.waitForTimeout(1500);
    await expect(page.locator(".modal.show")).toBeVisible();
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
    await page.keyboard.press("Escape");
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

/** Creates a tag and opens its dialog. */
async function openTag(page: Page) {
    await page.goto("./settings/tags");
    await page.getByRole("button", { name: "Add New Tag" }).click();
    const tag = page.locator(".modal", { has: page.locator("#tag-name") });
    await tag.locator("#tag-name").fill("Production");
    await tag.getByRole("combobox").first().click();
    await tag.getByRole("option", { name: "Orange" }).click();
    await tag.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await page.locator(".tags-list-row").click();
    await expect(tag).toBeFocused();
    return tag;
}

test("a key that a dialog ignores while it opens does not close the one below", async ({ page }) => {
    const tag = await openTag(page);
    const remove = tag.getByRole("button", { name: "Delete" });
    const question = page.getByRole("dialog").filter({ hasText: "Are you sure" });
    const expectBothOpen = async (options: PressOptions) => {
        const opened = await countOpened(page);
        await remove.focus();
        await pressEscape(remove, options);
        await expect.poll(opened).toBe(1);
        // A remembered key would close one of them now.
        await page.waitForTimeout(500);
        await expect(question).toBeVisible();
        await expect(tag).toBeVisible();
        await expect(page.locator(".modal-backdrop")).toHaveCount(2);
        await question.getByRole("button", { name: "No" }).click();
        await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    };
    await expectBothOpen({ repeat: true });
    await expectBothOpen({ isComposing: true });
    await page.evaluate(() => {
        window.addEventListener("keydown", (event) => event.preventDefault(), { capture: true });
    });
    await expectBothOpen({});
});

/**
 * Opens two dialogs at once, with a long fade: the question of the list of monitors, and above it the one of the page of
 * a monitor. Then presses Escape, if asked to only once that page is gone with its question.
 */
async function pressEscapeAboveTwo(page: Page, { isPageGone }: { isPageGone: boolean }) {
    await page.goto("./dashboard");
    await createManualMonitor(page, "Below");
    await page.addStyleTag({
        content: ".modal.fade, .modal.fade .modal-dialog, .modal-backdrop.fade { transition-duration: 3s !important; }",
    });
    await page.getByRole("checkbox", { name: "Select all monitors" }).check();
    const opened = await countOpened(page);
    await page.getByRole("button", { name: "Pause", exact: true }).evaluate(async (pause: HTMLElement, isLeaving) => {
        document.querySelector<HTMLElement>(".selection-row .dropdown-item")!.click();
        pause.click();
        if (isLeaving) {
            document.querySelector<HTMLElement>('a[href="/dashboard"]')!.click();
        }
        while (isLeaving && pause.isConnected) {
            await new Promise((resolve) => {
                setTimeout(resolve, 5);
            });
        }
        document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }, isPageGone);
    expect(await opened()).toBe(0);
    return opened;
}

const long = { timeout: 15_000 };

test("Escape closes only the upper one of two dialogs that are opening", async ({ page }) => {
    const opened = await pressEscapeAboveTwo(page, { isPageGone: false });
    await expect.poll(opened, long).toBe(2);
    await expect(page.locator(".modal-backdrop")).toHaveCount(1, long);
    await expect(page.locator(".modal.show")).toHaveCount(1);
    // The one that is left is the one of the list, which comes first in the page.
    const questions = page.locator(".modal", { hasText: "Are you sure want to pause?" });
    await expect(questions.first()).toBeVisible();
    await expect(questions.last()).toBeHidden();
    expect(errors).toEqual([]);
});

test("Escape closes an opening dialog after the one above it has gone away", async ({ page }) => {
    const opened = await pressEscapeAboveTwo(page, { isPageGone: true });
    await expect.poll(opened, long).toBe(1);
    await expect(page.locator(".modal-backdrop")).toHaveCount(0, long);
    expect(errors).toEqual([]);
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
    const tag = await openTag(page);
    await tag.getByRole("button", { name: "Delete" }).click();
    await question.getByRole("button", { name: "No" }).click();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    await expectLocked();

    // Escape closes the question that is opening, and not the dialog below it, which still has the focus.
    const remove = tag.getByRole("button", { name: "Delete" });
    await remove.focus();
    const opened = await countOpened(page);
    await pressEscape(remove);
    await expect.poll(opened).toBe(1);
    await expect(question).toBeHidden();
    await page.waitForTimeout(500);
    await expect(tag).toBeVisible();
    await expect(page.locator(".modal-backdrop")).toHaveCount(1);
    await expectLocked();

    await remove.click();
    await expect(question).toBeFocused();
    await page.locator('a[href="/dashboard"]').first().dispatchEvent("click");
    await page.waitForURL("**/dashboard");
    await expectClosed(page);
});
