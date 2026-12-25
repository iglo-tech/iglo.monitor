import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, openFromDetails, restoreSqliteSnapshot } from "../util-test";

const toggle = (page: Page) => page.getByLabel("Use a Remote Browser");
const select = (page: Page) => page.getByLabel("Remote Browser", { exact: true });

async function openForm(page: Page, name: string) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("real-browser");
    await page.getByTestId("friendly-name-input").fill(name);
    await page.getByTestId("url-input").fill("http://127.0.0.1:9/");
}

async function addFromForm(page: Page, name: string) {
    await page.getByRole("button", { name: "open modal to Add a Remote Browser" }).click();
    const modal = page.locator(".modal.show");
    await modal.locator("#remote-browser-name").fill(name);
    await modal.locator("#remote-browser-url").fill("ws://127.0.0.1:9");
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
}

async function save(page: Page) {
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

test.beforeEach(async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.goto("./dashboard");
    await login(page);
});

test("a monitor is not saved with the switch on and no remote browser", async ({ page }) => {
    await openForm(page, "rendered");
    await toggle(page).check();
    await expect(select(page).locator("option:checked")).toHaveText("Add a remote browser first.");
    await page.getByTestId("save-button").click();
    await expect(select(page)).toBeFocused();
    await expect(select(page)).toHaveJSProperty("validationMessage", "Add a remote browser first.");
    await expect(page).toHaveURL(/\/add$/);

    await addFromForm(page, "Berlin");
    await expect(select(page).locator("option:checked")).toHaveText("Berlin");
    await save(page);

    await openFromDetails(page, "Edit");
    await expect(toggle(page)).toBeChecked();
    await expect(select(page).locator("option:checked")).toHaveText("Berlin");
    await page.getByTestId("friendly-name-input").fill("renamed");
    await page.getByTestId("save-button").click();
    await expect(page.getByText("Saved.", { exact: true }).last()).toBeVisible();
    await page.reload();
    await expect(page.getByTestId("friendly-name-input")).toHaveValue("renamed");
    await expect(select(page).locator("option:checked")).toHaveText("Berlin");
});

test("a monitor asks for a choice if a remote browser was added elsewhere", async ({ page, context }) => {
    await openForm(page, "rendered");
    await toggle(page).check();
    const otherTab = await context.newPage();
    await otherTab.goto("./add");
    await otherTab.getByTestId("monitor-type-select").selectOption("real-browser");
    await toggle(otherTab).check();
    await addFromForm(otherTab, "Berlin");

    await expect(select(page).locator("option")).toHaveText(["Berlin"]);
    await page.getByTestId("save-button").click();
    await expect(select(page)).toHaveJSProperty(
        "validationMessage",
        "Choose a remote browser, or turn off “Use a Remote Browser”."
    );
    await expect(page).toHaveURL(/\/add$/);

    await toggle(page).uncheck();
    await save(page);
    await openFromDetails(page, "Edit");
    await expect(page.getByTestId("friendly-name-input")).toHaveValue("rendered");
    await expect(toggle(page)).not.toBeChecked();
});
