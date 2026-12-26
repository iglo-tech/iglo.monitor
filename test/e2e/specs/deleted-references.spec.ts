import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { login, openFromDetails, restoreSqliteSnapshot } from "../util-test";
import { dataDir } from "../../../config/playwright.config";

const gone = (name: string) => `“${name}” was selected here, but it no longer exists.`;

/** The rows of a query. It may also change rows in a way that the app does not, without foreign key checks. */
function database(sql: string): Array<Record<string, string | null>> {
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'db.run("PRAGMA busy_timeout = 5000");',
        'db.run("PRAGMA foreign_keys = OFF");',
        "console.log(JSON.stringify(db.query(process.argv[2]).all()));",
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), sql], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const rows: Array<Record<string, string | null>> = JSON.parse(result.stdout);
    return rows;
}

/** Adds an entry on its settings page. */
async function addEntry(page: Page, settings: string, button: string, fields: Record<string, string>) {
    await page.goto(`./settings/${settings}`);
    await page.getByRole("button", { name: button }).click();
    const modal = page.locator(".modal.show");
    for (const [field, value] of Object.entries(fields)) {
        await modal.locator(field).fill(value);
    }
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
}

const addDockerHost = (page: Page, name: string) =>
    addEntry(page, "docker-hosts", "Set Up Docker Host", { "#docker-name": name });
const addProxy = (page: Page, host: string) =>
    addEntry(page, "proxies", "Set Up Proxy", { "#proxy-host": host, "input[type=number]": "8080" });

/** Deletes an entry on its settings page in another tab. */
async function deleteEntryElsewhere(context: BrowserContext, settings: string, name: string) {
    const otherTab = await context.newPage();
    await otherTab.goto(`./settings/${settings}`);
    await otherTab.locator("li", { hasText: name }).getByText("Edit", { exact: true }).click();
    await otherTab.locator(".modal.show").getByRole("button", { name: "Delete" }).click();
    await otherTab.locator(".modal.show").getByRole("button", { name: "Yes" }).click();
    await expect(otherTab.locator("li", { hasText: name })).toHaveCount(0);
    await otherTab.close();
}

/** Holds back the replies with a monitor until the returned function is called. */
async function holdMonitorReplies(page: Page) {
    const requested = new Set<string>();
    const held: Array<() => void> = [];
    let holding = true;
    await page.routeWebSocket(/\/ws$/, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (frame.event === "getMonitor") {
                requested.add(frame.id);
            }
            server.send(message);
        });
        server.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (holding && frame.type === "reply" && requested.has(frame.id)) {
                held.push(() => socket.send(message));
            } else {
                socket.send(message);
            }
        });
    });
    return {
        held,
        release: () => {
            holding = false;
            held.forEach((send) => send());
        },
    };
}

async function openForm(page: Page, type: string, name: string) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption(type);
    await page.getByTestId("friendly-name-input").fill(name);
}

async function save(page: Page) {
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

/** Tries to save a Docker monitor although there is no Docker host. */
async function expectNoDockerHost(page: Page) {
    const select = page.getByLabel("Docker Host", { exact: true });
    await page.getByTestId("save-button").click();
    await expect(select).toBeFocused();
    await expect(select).toHaveJSProperty("validationMessage", "Not Available. Set Up a Docker Host First.");
}

test.describe("Entries that are deleted while the monitor form is open", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./dashboard");
        await expect(
            page.getByPlaceholder("Username").or(page.getByRole("link", { name: "Add New Monitor" }))
        ).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }
    });

    test("asks for another Docker host", async ({ page, context }) => {
        await addDockerHost(page, "Old host");
        await addDockerHost(page, "New host");
        await openForm(page, "docker", "container");
        await page.locator("#docker_container").fill("web");
        const select = page.getByLabel("Docker Host", { exact: true });
        await select.selectOption("Old host");

        await deleteEntryElsewhere(context, "docker-hosts", "Old host");
        await expect(page.getByText(gone("Old host"))).toBeVisible();
        await page.getByTestId("save-button").click();
        await expect(select).toHaveJSProperty("validity.valueMissing", true);
        await expect(page).toHaveURL(/\/add$/);

        await select.selectOption("New host");
        await expect(page.getByText(gone("Old host"))).toHaveCount(0);
        await save(page);
        expect(
            database(
                "SELECT h.name FROM monitor m JOIN docker_host h ON h.id = m.docker_host WHERE m.name = 'container'"
            )
        ).toEqual([{ name: "New host" }]);
    });

    test("asks for a new Docker host after the only one was deleted", async ({ page, context }) => {
        await addDockerHost(page, "Old host");
        await openForm(page, "docker", "container");
        await page.locator("#docker_container").fill("web");
        await page.getByLabel("Docker Host", { exact: true }).selectOption("Old host");
        await deleteEntryElsewhere(context, "docker-hosts", "Old host");
        await expect(page.getByText(gone("Old host"))).toBeVisible();
        await expectNoDockerHost(page);
        await expect(page).toHaveURL(/\/add$/);

        await page.getByRole("button", { name: "open modal to Set Up Docker Host" }).click();
        const modal = page.locator(".modal.show");
        await modal.locator("#docker-name").fill("New host");
        await modal.getByRole("button", { name: "Save" }).click();
        await expect(modal).toBeHidden();
        await page.getByLabel("Docker Host", { exact: true }).selectOption("New host");
        await save(page);
    });

    test("asks for a Docker host when a stored monitor has none, and can still pause it", async ({ page }) => {
        await openForm(page, "manual", "container");
        await save(page);
        database("UPDATE monitor SET type = 'docker', docker_container = 'web', docker_host = NULL");
        await page.reload();
        await openFromDetails(page, "Edit");
        await expect(page.locator("#docker_container")).toHaveValue("web");
        await page.getByTestId("friendly-name-input").fill("renamed");
        await expectNoDockerHost(page);
        expect(database("SELECT name FROM monitor")).toEqual([{ name: "container" }]);

        await page.goto(page.url().replace("edit", "dashboard"));
        await page.getByRole("button", { name: "Pause", exact: true }).click();
        await page.locator(".modal.show").getByRole("button", { name: "Yes" }).click();
        await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
    });

    test("saves an edited monitor without its deleted group", async ({ page, context }) => {
        await openForm(page, "group", "Production");
        await save(page);
        const group = page.url();
        await openForm(page, "manual", "child");
        await page.getByLabel("Monitor Group", { exact: true }).selectOption("Production");
        await save(page);
        await openFromDetails(page, "Edit");
        await expect(page.getByLabel("Monitor Group", { exact: true }).locator("option:checked")).toHaveText(
            "Production"
        );

        const otherTab = await context.newPage();
        await otherTab.goto(group);
        await otherTab.getByRole("button", { name: "Delete" }).first().click();
        await otherTab.locator(".modal.show").getByRole("button", { name: "Yes" }).click();

        await expect(page.getByText(gone("Production"))).toBeVisible();
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        expect(database("SELECT name, parent FROM monitor")).toEqual([{ name: "child", parent: null }]);
    });

    test("saves a new monitor without its deleted proxy", async ({ page, context }) => {
        await addProxy(page, "old-proxy.test");
        await addProxy(page, "new-proxy.test");
        await openForm(page, "http", "site");
        await page.getByTestId("url-input").fill("http://127.0.0.1:9/");
        await page.getByLabel("old-proxy.test").check();

        await deleteEntryElsewhere(context, "proxies", "old-proxy.test");
        await expect(page.getByText(gone("old-proxy.test:8080 (https)"))).toBeVisible();
        await expect(page.getByLabel("No Proxy")).toBeChecked();
        await save(page);
        expect(database("SELECT name, proxy_id FROM monitor")).toEqual([{ name: "site", proxy_id: null }]);
    });

    for (const form of ["edit", "clone"]) {
        test(`clears a Docker host that was deleted before the monitor to ${form} arrived`, async ({
            page,
            context,
        }) => {
            await addDockerHost(page, "Old host");
            await addDockerHost(page, "New host");
            await openForm(page, "docker", "container");
            await page.locator("#docker_container").fill("web");
            await page.getByLabel("Docker Host", { exact: true }).selectOption("Old host");
            await save(page);

            const { held, release } = await holdMonitorReplies(page);
            const lists = page
                .waitForEvent("websocket")
                .then((socket) =>
                    socket.waitForEvent("framereceived", ({ payload }) => String(payload).includes('"dockerHostList"'))
                );
            await page.goto(page.url().replace("dashboard", form));
            await lists;
            await expect.poll(() => held.length).toBeGreaterThan(0);
            await deleteEntryElsewhere(context, "docker-hosts", "Old host");
            release();
            await expect(page.getByText(gone("Old host"))).toBeVisible();
            await expect(page.getByLabel("Docker Host", { exact: true })).toHaveValue("");
        });
    }

    test("does not replace a deleted proxy with the default one", async ({ page, context }) => {
        await addProxy(page, "chosen-proxy.test");
        await page.goto("./settings/proxies");
        await page.getByRole("button", { name: "Set Up Proxy" }).click();
        const modal = page.locator(".modal.show");
        await modal.locator("#proxy-host").fill("default-proxy.test");
        await modal.locator("input[type=number]").fill("8080");
        await modal.locator("#mark-default").check();
        await modal.getByRole("button", { name: "Save" }).click();
        await expect(modal).toBeHidden();

        await openForm(page, "http", "site");
        await expect(page.getByLabel("default-proxy.test")).toBeChecked();
        await page.getByLabel("chosen-proxy.test").check();
        await deleteEntryElsewhere(context, "proxies", "chosen-proxy.test");
        await expect(page.getByText(gone("chosen-proxy.test:8080 (https)"))).toBeVisible();

        const otherTab = await context.newPage();
        await addProxy(otherTab, "third-proxy.test");
        await expect(page.getByLabel("third-proxy.test")).toBeVisible();
        await expect(page.getByLabel("No Proxy")).toBeChecked();
        await expect(page.getByText(gone("chosen-proxy.test:8080 (https)"))).toBeVisible();
    });

    test("turns off a deleted remote browser", async ({ page, context }) => {
        await addEntry(page, "remote-browsers", "Add Remote Browser", {
            "#remote-browser-name": "Berlin",
            "#remote-browser-url": "ws://127.0.0.1:9",
        });
        await openForm(page, "real-browser", "rendered");
        const toggle = page.getByLabel("Use a Remote Browser");
        await toggle.check();
        await expect(page.locator("option:checked", { hasText: "Berlin" })).toHaveCount(1);

        await deleteEntryElsewhere(context, "remote-browsers", "Berlin");
        await expect(page.getByText(gone("Berlin"))).toBeVisible();
        await expect(toggle).not.toBeChecked();
    });

    test("keeps a proxy that the form never listed", async ({ page, context }) => {
        await addProxy(page, "hidden-proxy.test");
        await addProxy(page, "other-proxy.test");
        await addProxy(page, "third-proxy.test");
        await openForm(page, "http", "site");
        await page.getByTestId("url-input").fill("http://127.0.0.1:9/");
        await page.getByLabel("hidden-proxy.test").check();
        await save(page);
        const edit = page.url().replace("dashboard", "edit");
        database("UPDATE proxy SET user_id = 999 WHERE host = 'hidden-proxy.test'");

        await page.goto(edit);
        await expect(page.getByLabel("other-proxy.test")).toBeVisible();
        await deleteEntryElsewhere(context, "proxies", "other-proxy.test");
        await expect(page.getByLabel("other-proxy.test")).toHaveCount(0);
        await expect(page.getByLabel("No Proxy")).not.toBeChecked();
        await expect(page.getByText("it no longer exists")).toHaveCount(0);
    });
});
