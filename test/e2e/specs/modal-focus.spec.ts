import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

test("the tag picker keeps early focus and the modal traps Tab in both directions", async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.goto("./add");
    await login(page);

    // Playwright's click waits for a stable position, usually past the fade.
    // Focus the searchable picker as soon as Bootstrap displays the dialog.
    const add = page.getByTestId("add-tag-button");
    await expect(add).toBeEnabled();
    const openedBeforeShown = await add.evaluate((button: HTMLButtonElement) => {
        const picker = document.querySelector<HTMLElement>('[data-testid="tag-color-select"]')!;
        const modal = picker.closest(".modal")!;
        return new Promise<boolean>((resolve) => {
            let opened = false;
            const observer = new MutationObserver(() => {
                if (modal.classList.contains("show")) {
                    observer.disconnect();
                    picker.querySelector("input")!.focus();
                    queueMicrotask(() => {
                        opened = picker.classList.contains("multiselect--active");
                    });
                }
            });
            observer.observe(modal, { attributes: true, attributeFilter: ["class"] });
            modal.addEventListener("shown.bs.modal", () => resolve(opened), { once: true });
            button.click();
        });
    });
    expect(openedBeforeShown).toBe(true);
    const picker = page.getByTestId("tag-color-select");
    await expect(picker.locator("input")).toBeFocused();
    await picker.getByRole("option", { name: "Orange" }).click();

    const dialog = page.getByRole("dialog");
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    await cancel.click();
    await expect(dialog).toBeHidden();
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    await add.click();
    await expect(dialog).toBeFocused();

    // With an empty draft, Cancel is the last enabled control.
    const first = dialog.getByRole("combobox").first().locator("input");
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(cancel).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused();
});
