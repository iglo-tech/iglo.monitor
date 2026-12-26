import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { addTag, formTags } from "../tag-helpers";
import { createManualMonitor, login, openFromDetails, restoreSqliteSnapshot } from "../util-test";

const gone = "“old tag” was selected here, but it no longer exists.";

const list = (page: Page) => page.getByTestId("monitor-list").locator(".item");

async function deleteTagElsewhere(context: BrowserContext, name: string) {
    const otherTab = await context.newPage();
    await otherTab.goto("./settings/tags");
    const row = otherTab.locator(".tags-list-row", { hasText: name });
    await row.locator(".btn-rm-tag").click();
    await otherTab.locator(".modal.show").getByRole("button", { name: "Yes" }).click();
    await expect(row).toHaveCount(0);
    await otherTab.close();
}

test.describe("a tag that another client deletes", () => {
    test("drops out of the filter of the monitor list", async ({ page, context }) => {
        const errors: Array<string> = [];
        page.on("console", (message) => {
            if (message.type() === "error") {
                errors.push(message.text());
            }
        });
        await createManualMonitor(page, "untagged");
        const filter = page.locator(".dropdown", { has: page.locator(".tags-dropdown-scroll") });
        const button = filter.locator("button");
        const entries = filter.locator(".dropdown-item");
        await expect(list(page)).toHaveCount(2);
        await button.click();
        await entries.filter({ hasText: "old tag" }).click();
        await expect(list(page)).toHaveCount(1);
        await expect(button).toHaveText("old tag");

        await deleteTagElsewhere(context, "old tag");
        await expect(list(page)).toHaveCount(2);
        await expect(button).toHaveText("Tags");
        await button.click();
        await expect(entries).toHaveText(["No tags found."]);
        await expect(button).toHaveText("Tags");
        expect(errors).toEqual([]);
    });

    test("can still be removed in an open form", async ({ page, context }) => {
        await openFromDetails(page, "Edit");
        await expect(formTags(page)).toHaveText(["old tag"]);
        await deleteTagElsewhere(context, "old tag");
        await formTags(page).locator(".btn-remove").click();
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        await expect(page.getByTestId("save-button")).toBeEnabled();
        await expect(page.getByText("The monitor does not have this tag.")).toHaveCount(0);
        await expect(formTags(page)).toHaveCount(0);
    });
});

async function chooseTag(page: Page, name: string) {
    await page.getByTestId("add-tag-button").click();
    const modal = page.locator(".modal.show");
    await modal.locator(".multiselect").first().click();
    await modal.getByRole("option", { name }).click();
    await page.getByTestId("add-tags-final-button").click();
    await expect(modal).toBeHidden();
}

test.beforeEach(async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill("source");
    await addTag(page, "old tag");
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
});

for (const form of ["Add", "Edit", "Clone"]) {
    test(`${form} names a deleted tag before anything is saved`, async ({ page, context }) => {
        if (form === "Edit") {
            await createManualMonitor(page, "edited");
        }
        if (form === "Add") {
            await page.goto("./add");
            await page.getByTestId("monitor-type-select").selectOption("manual");
        } else {
            await openFromDetails(page, form);
            await expect(page.getByTestId("friendly-name-input")).toHaveValue(
                form === "Edit" ? "edited" : "Clone of source"
            );
        }
        if (form !== "Clone") {
            await chooseTag(page, "old tag");
        }
        await expect(formTags(page)).toHaveText(["old tag"]);
        await page.getByTestId("friendly-name-input").fill("changed");
        await addTag(page, "new tag");
        await deleteTagElsewhere(context, "old tag");

        const formURL = page.url();
        const names = page.getByTestId("monitor-list").getByText("changed", { exact: true });
        await page.getByTestId("save-button").click();
        await expect(page.getByRole("status").filter({ hasText: gone })).toBeVisible();
        await expect(page.locator(".Vue-Toastification__toast", { hasText: gone })).toBeVisible();
        await expect(page.getByTestId("save-button")).toBeEnabled();
        await expect(formTags(page)).toHaveText(["new tag"]);
        await expect(names).toHaveCount(0);
        expect(page.url()).toBe(formURL);

        await page.getByTestId("save-button").click();
        await expect(names).toHaveCount(1);
        await expect(page.getByRole("status").filter({ hasText: gone })).toHaveCount(0);
        await expect(page.getByText("FOREIGN KEY")).toHaveCount(0);
        await expect(page.getByTestId("monitor-list").getByText("new tag")).toBeVisible();
    });
}

interface TagCheck {
    next?: "lost" | "held";
    release?: () => void;
    /** The monitors that were sent. */
    added: Array<{ name: string; url?: string; remote_browser?: number | null }>;
}

/** Loses the answer to the next tag check together with the connection, or holds it back. */
async function interceptTagCheck(page: Page) {
    const state: TagCheck = { added: [] };
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        let heldID: string | undefined = undefined;
        socket.onMessage((data) => {
            const { event, id, args } = JSON.parse(String(data));
            if (event === "add") {
                state.added.push(args[0]);
            }
            if (event === "getTags" && state.next === "lost") {
                state.next = undefined;
                void socket.close();
                void server.close();
                return;
            }
            if (event === "getTags" && state.next === "held") {
                state.next = undefined;
                heldID = id;
            }
            server.send(data);
        });
        server.onMessage((data) => {
            const { type, id } = JSON.parse(String(data));
            if (type === "reply" && heldID !== undefined && id === heldID) {
                state.release = () => socket.send(data);
            } else {
                socket.send(data);
            }
        });
    });
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill("checked");
    await chooseTag(page, "old tag");
    return state;
}

test("a save can be repeated if the connection is lost during the tag check", async ({ page }) => {
    const state = await interceptTagCheck(page);
    state.next = "lost";
    await page.getByTestId("save-button").click();
    await expect(
        page.locator(".Vue-Toastification__toast", { hasText: "The connection was lost. Try again." })
    ).toBeVisible();
    await expect(page.getByTestId("save-button")).toBeEnabled();

    await expect(page.locator(".lost-connection")).toBeVisible();
    await expect(page.locator(".lost-connection")).toHaveCount(0);
    await expect(page.getByTestId("monitor-list").getByText("source")).toBeVisible();
    // A save that was only delayed would arrive now.
    await page.waitForTimeout(2000);
    expect(state.added).toEqual([]);
    await expect(page.getByTestId("friendly-name-input")).toHaveValue("checked");
    await expect(formTags(page)).toHaveText(["old tag"]);

    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
    expect(state.added.map(({ name }) => name)).toEqual(["checked"]);
    await expect(page.getByTestId("monitor-list").getByText("old tag")).toHaveCount(2);
});

test("a change during the tag check is not saved unchecked", async ({ page }) => {
    const state = await interceptTagCheck(page);
    state.next = "held";
    await page.getByTestId("save-button").click();
    await expect.poll(() => state.release !== undefined).toBe(true);
    await page.getByTestId("friendly-name-input").fill("unchecked");
    state.release!();
    await page.waitForURL("**/dashboard/*");
    expect(state.added.map(({ name }) => name)).toEqual(["checked"]);
});

test("a retry after a lost tag check saves the group and the monitor as they were checked", async ({ page }) => {
    const state = await interceptTagCheck(page);
    const remote = page.getByLabel("Use a Remote Browser");
    await page.getByTestId("monitor-type-select").selectOption("real-browser");
    await page.getByTestId("url-input").fill("http://127.0.0.1:9/");
    await page
        .locator(".input-group", { has: page.locator("#monitorGroupSelector") })
        .getByRole("button")
        .click();
    await page.getByLabel("Group Name").fill("Production");
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByLabel("Group Name")).toBeHidden();

    state.next = "lost";
    await page.getByTestId("save-button").click();
    await expect(
        page.locator(".Vue-Toastification__toast", { hasText: "The connection was lost. Try again." })
    ).toBeVisible();
    await expect(page.getByTestId("save-button")).toBeEnabled();
    await expect(page.locator(".lost-connection")).toBeVisible();
    await expect(page.locator(".lost-connection")).toHaveCount(0);
    await expect(page.getByTestId("monitor-list").getByText("source")).toBeVisible();

    await remote.check();
    await page.getByTestId("save-button").click();
    await expect(page.getByLabel("Remote Browser", { exact: true })).toBeFocused();
    expect(state.added).toEqual([]);
    await remote.uncheck();

    state.next = "held";
    await page.getByTestId("save-button").click();
    await expect.poll(() => state.release !== undefined).toBe(true);
    await remote.check();
    await page.getByTestId("url-input").fill("not a URL");
    state.release!();
    await page.waitForURL("**/dashboard/*");
    expect(state.added).toHaveLength(2);
    expect(state.added[0]).toMatchObject({ name: "Production" });
    expect(state.added[1]).toMatchObject({ name: "checked", url: "http://127.0.0.1:9/", remote_browser: null });
    // The new group is collapsed in the list, so the details show the tag.
    await expect(page.locator("h1 ~ .d-flex .tags").getByText("old tag")).toHaveCount(1);
});
