import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { dataDir } from "../../../config/playwright.config";
import { restoreSqliteSnapshot } from "../util-test";

function renameUser(name: string) {
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'db.run("PRAGMA busy_timeout = 5000");',
        'db.query("UPDATE user SET username = ?").run(process.argv[2]);',
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), name], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
}

test.afterEach(async () => {
    await restoreSqliteSnapshot();
});

for (const [name, initial] of [
    ["łukasz Żółć", "Ł"],
    ["🦊 fox", "🦊"],
] as const) {
    test(`the profile shows the user name ${name} after a login and after a reload`, async ({ page }) => {
        await restoreSqliteSnapshot();
        renameUser(name);
        await page.goto("./dashboard");
        await page.getByPlaceholder("Username").fill(name);
        await page.getByPlaceholder("Password", { exact: true }).fill("admin123");
        await page.getByLabel("Remember me").check();
        await page.getByRole("button", { name: "Log in" }).click();

        const picture = page.locator(".profile-pic");
        await expect(picture).toHaveText(initial);
        await picture.click();
        await expect(page.locator(".dropdown-menu strong", { hasText: name })).toBeVisible();

        await page.reload();
        await expect(picture).toHaveText(initial);
        await picture.click();
        await expect(page.locator(".dropdown-menu strong", { hasText: name })).toBeVisible();
    });
}
