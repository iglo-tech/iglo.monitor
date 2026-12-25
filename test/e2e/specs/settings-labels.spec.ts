import { expect, test } from "@playwright/test";
import type { Locator } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

const pages = [
    "general",
    "appearance",
    "notifications",
    "reverse-proxy",
    "tags",
    "monitor-history",
    "docker-hosts",
    "remote-browsers",
    "security",
    "api-keys",
    "proxies",
    "about",
];

test.beforeEach(async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.goto("./dashboard");
    await login(page);
});

test("a click on a label of the general settings goes to its own field", async ({ page }) => {
    await page.goto("./settings/general");
    // A click on the label of a locked field goes nowhere, such as on the server timezone if `TZ` sets it.
    const labels = page.locator("form div:not(:has(> :disabled)) > label[for]").filter({ visible: true });
    await expect(labels.filter({ hasText: "Chrome/Chromium Executable" })).toBeVisible();
    const count = await labels.count();
    expect(count).toBeGreaterThanOrEqual(6);
    for (let index = 0; index < count; index++) {
        const label = labels.nth(index);
        await label.click();
        const isOwnField = await label.evaluate((element) => {
            const field = document.activeElement;
            return field !== null && field !== document.body && element.parentElement?.contains(field) === true;
        });
        expect(isOwnField, `label "${(await label.innerText()).trim()}"`).toBe(true);
    }
});

test("no settings page uses an ID twice", async ({ page }) => {
    for (const name of pages) {
        await page.goto(`./settings/${name}`);
        await expect(page.locator(".settings-content .mx-3 > *").first()).toBeVisible();
        if (name === "security") {
            // These fields appear once the settings have arrived.
            await expect(page.getByRole("button", { name: "Update Password" })).toBeVisible();
        }
        const repeated = await page.evaluate(() => {
            const ids = Array.from(document.querySelectorAll("[id]"), ({ id }) => id);
            return ids.filter((id, index) => ids.indexOf(id) !== index);
        });
        expect(repeated, name).toEqual([]);
    }
});

/** Labels without a field and IDs used twice, with each choice of the form and each switch turned on. */
function findProblems(dialog: Locator) {
    return dialog.evaluate(async (root) => {
        const problems = new Set<string>();
        const check = async (state: string) => {
            await new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            });
            for (const label of root.querySelectorAll("label")) {
                if (!label.control) {
                    problems.add(`${state}: the label "${label.textContent.trim()}" has no field`);
                }
            }
            const ids = Array.from(document.querySelectorAll("[id]"), ({ id }) => id);
            for (const id of ids.filter((value, index) => ids.indexOf(value) !== index)) {
                problems.add(`${state}: the ID "${id}" is used twice`);
            }
        };
        const switchOn = async () => {
            for (const box of root.querySelectorAll<HTMLInputElement>("input[type=checkbox]:not(:checked)")) {
                box.click();
                await check(box.id);
            }
        };
        await check("as opened");
        await switchOn();
        const selects = Array.from(root.querySelectorAll("select")).filter(({ id }) => id !== "notification-type");
        for (const select of selects) {
            for (const option of Array.from(select.options)) {
                select.value = option.value;
                select.dispatchEvent(new Event("change", { bubbles: true }));
                await check(`${select.id} = ${option.value}`);
                await switchOn();
            }
        }
        return Array.from(problems);
    });
}

for (const [name, button] of [
    ["tags", "Add New Tag"],
    ["docker-hosts", "Set Up Docker Host"],
    ["remote-browsers", "Add Remote Browser"],
    ["proxies", "Set Up Proxy"],
    ["api-keys", "Add API Key"],
    ["security", "2FA Settings"],
]) {
    test(`each label of the dialog "${button}" has its own field`, async ({ page }) => {
        await page.goto(`./settings/${name}`);
        await page.getByRole("button", { name: button }).click();
        const dialog = page.locator(".modal.show");
        await expect(dialog).toBeVisible();
        expect(await findProblems(dialog)).toEqual([]);
    });
}

test("each label of the notification dialog has its own field, for every type", async ({ page }) => {
    test.setTimeout(240_000);
    await page.goto("./settings/notifications");
    await page.getByRole("button", { name: "Set Up Notification" }).click();
    const dialog = page.locator(".modal.show");
    const type = dialog.locator("#notification-type");
    await expect(type).toBeVisible();
    const types = await type
        .locator("option")
        .evaluateAll((options) => options.map((option) => option.getAttribute("value")));
    expect(types.length).toBeGreaterThan(50);

    // Between the fields that every type has.
    const form = dialog.locator(
        ".modal-body > :not(:last-child, :has(#notification-type, #notification-name, #notification-resend-interval))"
    );
    const problems: Array<string> = [];
    for (const value of types) {
        // The form of the previous type stays until that of the new one is loaded.
        await form.evaluateAll((elements) => elements.forEach((element) => element.setAttribute("data-previous", "")));
        await type.selectOption(value);
        await expect(form.and(dialog.locator("[data-previous], :has(.spinner-border)"))).toHaveCount(0);
        await expect(form.first()).toBeVisible();
        problems.push(...(await findProblems(dialog)).map((problem) => `${value}, ${problem}`));
    }
    expect(problems).toEqual([]);
});
