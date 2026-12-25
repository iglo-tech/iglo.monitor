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
    const isTimezoneLocked = await page.locator("#serverTimezone").isDisabled();
    expect(count).toBeGreaterThanOrEqual(isTimezoneLocked ? 5 : 6);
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

test("each label of the settings pages has its own field, and no ID is used twice", async ({ page }) => {
    const problems: Array<string> = [];
    for (const name of pages) {
        await page.goto(`./settings/${name}`);
        await expect(page.locator(".settings-content .mx-3 > *").first()).toBeVisible();
        if (name === "security") {
            // These fields appear once the settings have arrived.
            await expect(page.getByRole("button", { name: "Update Password" })).toBeVisible();
        }
        problems.push(
            ...(await findProblems(page.locator(".settings-content"), false)).map((problem) => `${name}, ${problem}`)
        );
    }
    expect(problems).toEqual([]);
});

/**
 * Labels without a field of their own, fields and groups without a name, and IDs used twice.
 * @param isDialog Also looks at each option of each select and at each switch, on and off. A field that only some
 * options show is looked at while one of them is chosen.
 */
function findProblems(content: Locator, isDialog: boolean) {
    return content.evaluate(async (root, isExplored) => {
        type Choice = HTMLInputElement | HTMLSelectElement;
        const problems = new Set<string>();
        const check = async (state: string) => {
            await new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
            });
            const controls = new Set<Element>();
            for (const label of root.querySelectorAll("label")) {
                const text = label.textContent.trim();
                if (!label.control) {
                    problems.add(`${state}: the label "${text}" has no field`);
                } else if (!root.contains(label.control)) {
                    problems.add(`${state}: the label "${text}" belongs to a field of the page underneath`);
                } else if (controls.has(label.control)) {
                    problems.add(`${state}: the field of the label "${text}" has another label`);
                } else {
                    controls.add(label.control);
                }
            }
            for (const field of root.querySelectorAll<HTMLInputElement>("input, select, textarea")) {
                if (field.labels?.length === 0 && !field.ariaLabel && !field.placeholder && !field.ariaHidden) {
                    problems.add(`${state}: the field "${field.id}" has no name`);
                }
            }
            for (const group of root.querySelectorAll("[role=group], [role=radiogroup]")) {
                if (!document.getElementById(group.getAttribute("aria-labelledby") ?? "")) {
                    problems.add(`${state}: a group has no heading`);
                }
            }
            const ids = Array.from(document.querySelectorAll("[id]"), ({ id }) => id);
            for (const id of ids.filter((value, index) => ids.indexOf(value) !== index)) {
                problems.add(`${state}: the ID "${id}" is used twice`);
            }
        };
        await check("as opened");
        if (!isExplored) {
            return Array.from(problems);
        }

        const findChoices = () => {
            const choices = root.querySelectorAll<Choice>(
                "select:not(#notification-type, :disabled), [type=checkbox]:not(:disabled)"
            );
            for (const { id, type } of choices) {
                if (!id) {
                    problems.add(`a field of the type ${type} has no ID, so its options were not looked at`);
                }
            }
            return Array.from(choices, ({ id }) => id).filter(Boolean);
        };
        const choose = async (id: string, option: number, parents: string) => {
            const choice = root.querySelector<Choice>(`#${CSS.escape(id)}`);
            const state = `${parents}${id} = ${option}`;
            if (!choice) {
                problems.add(`${state}: the field is gone before it was looked at`);
                return;
            }
            if ("options" in choice) {
                choice.selectedIndex = option;
                choice.dispatchEvent(new Event("change", { bubbles: true }));
            } else if (choice.checked !== (option === 1)) {
                choice.click();
            }
            await check(state);
        };
        const explored = new Set<string>();
        const explore = async (id: string, parents: string) => {
            explored.add(id);
            const choice = root.querySelector<Choice>(`#${CSS.escape(id)}`);
            const count = choice && "options" in choice ? choice.options.length : 2;
            const shown: Array<Array<string>> = [];
            for (let option = 0; option < count; option++) {
                await choose(id, option, parents);
                shown.push(findChoices());
            }
            // Fields that depend on this choice are looked at while an option that shows them is chosen.
            for (const [option, choices] of shown.entries()) {
                const children = choices.filter(
                    (child) => !explored.has(child) && shown.some((others) => !others.includes(child))
                );
                for (const child of children) {
                    await choose(id, option, parents);
                    await explore(child, `${parents}${id} = ${option}, `);
                }
            }
        };
        let next = findChoices().find((id) => !explored.has(id));
        while (next !== undefined) {
            await explore(next, "");
            next = findChoices().find((id) => !explored.has(id));
        }
        return Array.from(problems);
    }, isDialog);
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
        expect(await findProblems(dialog, true)).toEqual([]);
    });
}

test("each label of the notification dialog has its own field over the monitor form, for every type", async ({
    page,
}) => {
    test.setTimeout(240_000);
    // The monitor form stays in the page underneath, and that of an SMTP monitor has a hostname and a port too.
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("smtp");
    await expect(page.locator("#hostname")).toBeVisible();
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
        problems.push(...(await findProblems(dialog, true)).map((problem) => `${value}, ${problem}`));
    }
    expect(problems).toEqual([]);
});
