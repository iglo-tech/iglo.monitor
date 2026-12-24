import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";

export function formTags(page: Page) {
    // The list above the button. The hidden dialog keeps its own copy of the staged tags.
    return page.getByTestId("add-tag-button").locator("xpath=../preceding-sibling::div[1]").locator(".tag-wrapper");
}

export async function addTag(page: Page, name: string) {
    await page.getByTestId("add-tag-button").click();
    await page.getByTestId("tag-name-input").fill(name);
    const color = page.locator(".multiselect", { has: page.getByPlaceholder("color") });
    await color.click();
    await color.getByRole("option").first().click();
    await page.getByTestId("add-tags-final-button").click();
    await expect(page.getByTestId("tag-name-input")).toBeHidden();
}
