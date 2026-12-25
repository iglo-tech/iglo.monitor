import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

for (const type of ["http", "globalping"]) {
    test(`the request and the authentication of a ${type} monitor each have their own method`, async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./dashboard");
        await login(page);
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption(type);
        if (type === "globalping") {
            await page.getByTestId("monitor-subtype-select").selectOption("http");
        }
        const methods = page.getByLabel("Method", { exact: true });
        await expect(methods).toHaveCount(2);
        await methods.first().selectOption("HEAD");
        await methods.last().selectOption("basic");
        await expect(methods.first()).toHaveValue("HEAD");
        await expect(page.locator("#method")).toHaveCount(1);
    });
}
