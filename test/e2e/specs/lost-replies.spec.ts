import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addTag, formTags } from "../tag-helpers";
import {
    createManualMonitor,
    expectAfterPassword,
    login,
    openFromDetails,
    restoreSqliteSnapshot,
    selectAffectedMonitor,
} from "../util-test";

const tryAgain = "The connection was lost. Try again.";
const checkList = "The connection was lost. The entry may already be saved. Check the list before you save again.";

interface NextLoss {
    event?: string | undefined;
    lost?: "request" | "reply";
    /** How many of these requests pass before the lost one. */
    passing?: number;
    /** The request whose reply waits for its release. */
    held?: string | undefined;
}

/** Closes the connection instead of the next request with this event, or instead of its reply. */
async function interceptConnection(page: Page) {
    const next: NextLoss = {};
    const sent: Array<string> = [];
    let release: (() => void) | undefined;
    let losesList = false;
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        let lostID: string | undefined;
        let heldID: string | undefined;
        let withholdsList = losesList;
        const closeBoth = () => {
            void socket.close();
            void server.close();
        };
        socket.onMessage((data) => {
            const { event, id } = JSON.parse(String(data));
            if (event === next.event && next.passing) {
                next.passing--;
            } else if (event === next.event) {
                next.event = undefined;
                if (next.lost === "request") {
                    closeBoth();
                    return;
                }
                lostID = id;
            }
            if (event === next.held) {
                next.held = undefined;
                heldID = id;
            }
            if (event === "getMonitorList") {
                withholdsList = false;
            }
            sent.push(event);
            server.send(data);
        });
        server.onMessage((data) => {
            const { type, id, event } = JSON.parse(String(data));
            if (type === "reply" && id !== undefined && id === lostID) {
                closeBoth();
            } else if (type === "reply" && id !== undefined && id === heldID) {
                release = () => socket.send(data);
            } else if (
                !(event === "monitorList" && withholdsList) &&
                !(event === "updateMonitorIntoList" && losesList && lostID !== undefined)
            ) {
                socket.send(data);
            }
        });
    });
    return {
        sent,
        lose: (lost: "request" | "reply", event: string, passing = 0) => {
            Object.assign(next, { event, lost, passing });
        },
        /** Keeps the next reply to this event. The result passes it on, once the server has sent it. */
        hold: (event: string) => {
            next.held = event;
            release = undefined;
            return async () => {
                await expect.poll(() => release).toBeDefined();
                release?.();
            };
        },
        /** Loses the update of the monitor list too, and keeps the list of the next connection until the page asks for it. */
        withholdList: () => {
            losesList = true;
        },
    };
}

const names = (page: Page, name: string) => page.getByTestId("monitor-list").getByText(name, { exact: true });

const toast = (page: Page, text: string) => page.locator(".Vue-Toastification__toast", { hasText: text });

async function expectLost(page: Page, message: string) {
    await expect(toast(page, message)).toHaveCount(1);
    await expect(page.locator(".lost-connection")).toBeVisible();
}

async function reconnect(page: Page) {
    await expect(page.locator(".lost-connection")).toHaveCount(0);
    // The page shows its lists again after the login of the new connection.
    await page.waitForTimeout(500);
}

const selectedOption = (id: string) => async (page: Page, name: string) => {
    await expect(page.locator(id).locator("option:checked")).toHaveText(name);
};

let connection: Awaited<ReturnType<typeof interceptConnection>>;

test.beforeEach(async ({ page }) => {
    await restoreSqliteSnapshot();
    connection = await interceptConnection(page);
});

test("a login can be repeated", async ({ page }) => {
    await page.goto("./dashboard");
    await page.getByPlaceholder("Username").fill("admin");
    await page.getByPlaceholder("Password", { exact: true }).fill("admin123");
    connection.lose("request", "login");
    const submit = page.getByRole("button", { name: "Log in" });
    await submit.click();
    await expect(page.getByRole("alert").filter({ hasText: tryAgain })).toBeVisible();
    await expect(submit).toBeEnabled();
    await reconnect(page);
    await submit.click();
    await expectAfterPassword(page.getByRole("link", { name: "Add New Monitor" }));
});

test.describe("after a login", () => {
    test.beforeEach(async ({ page }) => {
        await page.goto("./dashboard");
        await login(page);
    });

    test("a monitor that is too large to send is explained, and the form keeps it", async ({ page }) => {
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("manual");
        await page.getByTestId("friendly-name-input").fill("too large");
        const description = page.locator("#description");
        const long = "x".repeat(4 * 1024 * 1024);
        await description.fill(long);
        const save = page.getByTestId("save-button");
        await save.click();
        await expect(toast(page, "This is too large to send. Shorten the longest text and try again.")).toHaveCount(1);
        await expect(page.locator(".lost-connection")).toHaveCount(0);
        expect(connection.sent).not.toContain("add");
        expect(await description.evaluate((input: HTMLInputElement) => input.value.length)).toBe(long.length);

        await description.fill("short");
        await save.click();
        await expect(names(page, "too large")).toBeVisible();
    });

    test("a new monitor whose reply was lost is not sent again on its own", async ({ page }) => {
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("manual");
        await page.getByTestId("friendly-name-input").fill("added");
        await addTag(page, "kept");
        connection.lose("reply", "add");
        await page.getByTestId("save-button").click();
        await expectLost(page, checkList);
        await expect(page.getByTestId("save-button")).toBeEnabled();
        await reconnect(page);
        await expect(names(page, "added")).toHaveCount(1);
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("added");
        await expect(formTags(page)).toHaveText(["kept"]);
        expect(connection.sent.filter((event) => event === "add")).toHaveLength(1);
        expect(connection.sent).not.toContain("addTag");
    });

    test("an edit of a monitor can be repeated, also if only a tag was lost", async ({ page }) => {
        await createManualMonitor(page, "before");
        await openFromDetails(page, "Edit");
        const name = page.getByTestId("friendly-name-input");
        const save = page.getByTestId("save-button");
        await expect(name).toHaveValue("before");
        await name.fill("after");
        await addTag(page, "late tag");

        connection.lose("request", "editMonitor");
        await save.click();
        await expectLost(page, tryAgain);
        await expect(save).toBeEnabled();
        await reconnect(page);
        await expect(names(page, "before")).toHaveCount(1);
        await expect(name).toHaveValue("after");

        connection.lose("reply", "addMonitorTag");
        await save.click();
        await expect(toast(page, tryAgain)).toHaveCount(2);
        await expect(save).toBeEnabled();
        await reconnect(page);
        await expect(names(page, "after")).toHaveCount(1);
        await expect(formTags(page)).toHaveText(["late tag"]);

        await save.click();
        await expect(toast(page, "Saved.")).toHaveCount(1);
        await expect(page.getByTestId("monitor-list").getByText("late tag")).toHaveCount(1);
        await expect(formTags(page)).toHaveText(["late tag"]);
        expect(connection.sent.filter((event) => event === "addTag")).toHaveLength(1);
        expect(connection.sent.filter((event) => event === "addMonitorTag")).toHaveLength(1);
    });

    test("a removed tag whose reply was lost is not removed again", async ({ page }) => {
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("manual");
        await page.getByTestId("friendly-name-input").fill("untagged");
        await addTag(page, "old tag");
        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");
        await openFromDetails(page, "Edit");
        await expect(formTags(page)).toHaveText(["old tag"]);
        await formTags(page).locator(".btn-remove").click();

        connection.lose("reply", "deleteMonitorTag");
        await page.getByTestId("save-button").click();
        await expectLost(page, tryAgain);
        await reconnect(page);
        await page.getByTestId("save-button").click();
        await expect(toast(page, "Saved.")).toHaveCount(1);
        await expect(formTags(page)).toHaveCount(0);
        expect(connection.sent.filter((event) => event === "deleteMonitorTag")).toHaveLength(1);
    });

    for (const lost of ["request", "reply"] as const) {
        test(`a new monitor stays in the form until its tags are stored, after a lost ${lost}`, async ({ page }) => {
            await createManualMonitor(page, "original");
            const path = lost === "request" ? "./add" : page.url().replace("dashboard", "clone");
            await page.goto(path);
            const name = page.getByTestId("friendly-name-input");
            const save = page.getByTestId("save-button");
            if (lost === "request") {
                await page.getByTestId("monitor-type-select").selectOption("manual");
            } else {
                await expect(name).toHaveValue(/original/);
            }
            await name.fill("tagged later");
            await addTag(page, "first tag");
            await addTag(page, "second tag");

            connection.lose(lost, "addMonitorTag");
            await save.click();
            await expectLost(page, tryAgain);
            await expect(save).toBeEnabled();
            await expect(toast(page, "Added")).toHaveCount(0);
            expect(new URL(page.url()).pathname).toMatch(/^\/(add|clone\/\d+)$/);
            await reconnect(page);
            await expect(formTags(page)).toHaveText(["first tag", "second tag"]);

            await name.fill("renamed");
            await save.click();
            await page.waitForURL("/dashboard/*");
            const list = page.getByTestId("monitor-list");
            await expect(list.getByText("first tag")).toHaveCount(1);
            await expect(list.getByText("second tag")).toHaveCount(1);
            await expect(names(page, "renamed")).toHaveCount(1);
            await expect(names(page, "tagged later")).toHaveCount(0);
            // The original, which was added on the page before, and this one.
            expect(connection.sent.filter((event) => event === "add")).toHaveLength(2);
        });
    }

    test("a new monitor that was deleted before the next save is added again", async ({ page, context }) => {
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("manual");
        await page.getByTestId("friendly-name-input").fill("deleted meanwhile");
        await addTag(page, "first tag");
        await addTag(page, "second tag");
        connection.lose("request", "addMonitorTag", 1);
        await page.getByTestId("save-button").click();
        await expectLost(page, tryAgain);
        await reconnect(page);
        await expect(names(page, "deleted meanwhile")).toHaveCount(1);

        const otherTab = await context.newPage();
        await otherTab.goto("./dashboard");
        await names(otherTab, "deleted meanwhile").click();
        await otherTab.getByRole("button", { name: "Delete", exact: true }).click();
        await otherTab.locator(".modal.show").getByRole("button", { name: "Yes" }).click();
        await expect(names(page, "deleted meanwhile")).toHaveCount(0);
        await otherTab.close();

        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");
        await expect(names(page, "deleted meanwhile")).toHaveCount(1);
        await expect(page.getByTestId("monitor-list").getByText("first tag")).toHaveCount(1);
        await expect(page.getByTestId("monitor-list").getByText("second tag")).toHaveCount(1);
        expect(connection.sent.filter((event) => event === "addTag")).toHaveLength(2);
        expect(connection.sent.filter((event) => event === "add")).toHaveLength(2);
        expect(connection.sent).not.toContain("editMonitor");
    });

    test("a new maintenance stays in the form", async ({ page }) => {
        await createManualMonitor(page, "target");
        await page.goto("./add-maintenance");
        await page.locator("#name").fill("Window");
        await page.locator("#strategy").selectOption("manual");
        await selectAffectedMonitor(page, "target");
        connection.lose("reply", "addMaintenance");
        await page.locator("#monitor-submit-btn").click();
        await expectLost(page, checkList);
        await expect(page.locator("#monitor-submit-btn")).toBeEnabled();
        await reconnect(page);
        await expect(page.locator("#name")).toHaveValue("Window");
        await page.goto("./maintenance");
        await expect(page.getByText("Window", { exact: true })).toHaveCount(1);
    });

    test("a dialog can be used again after an add, a test and an edit", async ({ page }) => {
        await page.goto("./settings/docker-hosts");
        await page.getByRole("button", { name: "Set Up Docker Host" }).click();
        const dialog = page.locator(".modal.show");
        const save = dialog.getByRole("button", { name: "Save" });
        await dialog.locator("#docker-name").fill("Local");

        connection.lose("request", "testDockerHost");
        await dialog.getByRole("button", { name: "Test" }).click();
        await expectLost(page, tryAgain);
        await expect(save).toBeEnabled();

        // Without a connection nothing is sent, so nothing can be stored either.
        await save.click();
        await expect(toast(page, tryAgain)).toHaveCount(2);
        await reconnect(page);
        await page.waitForTimeout(1000);
        expect(connection.sent).not.toContain("addDockerHost");

        connection.lose("reply", "addDockerHost");
        await save.click();
        await expectLost(page, checkList);
        await expect(save).toBeEnabled();
        await expect(dialog.locator("#docker-name")).toHaveValue("Local");
        await reconnect(page);
        await dialog.getByRole("button", { name: "Close" }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page.locator(".dockerHost-list li", { hasText: "Local" })).toHaveCount(1);
    });

    test("a late reply leaves the next Docker host alone", async ({ page }) => {
        await page.goto("./settings/docker-hosts");
        const add = page.getByRole("button", { name: "Set Up Docker Host" });
        const dialog = page.locator(".modal.show");
        const name = dialog.locator("#docker-name");
        const save = dialog.getByRole("button", { name: "Save" });
        const entries = page.locator(".dockerHost-list li");
        await add.click();
        await name.fill("slow");
        const release = connection.hold("addDockerHost");
        await save.click();
        await expect(save).toBeDisabled();
        await dialog.getByRole("button", { name: "Close" }).click();
        await expect(dialog).toHaveCount(0);

        await add.click();
        await name.fill("next");
        await expect(save).toBeEnabled();
        await release();
        await expect(toast(page, "Saved")).toHaveCount(1);
        // A dialog that closes would be gone by then.
        await page.waitForTimeout(500);
        await expect(name).toHaveValue("next");
        await save.click();
        await expect(dialog).toHaveCount(0);
        await expect(entries).toHaveCount(2);
        await expect(entries.filter({ hasText: "slow" })).toHaveCount(1);
        await expect(entries.filter({ hasText: "next" })).toHaveCount(1);
    });

    const choices = [
        {
            kind: "Docker host",
            type: "docker",
            event: "addDockerHost",
            button: "open modal to Set Up Docker Host",
            nameField: "#docker-name",
            fields: {},
            expectChosen: selectedOption("#docker-host"),
        },
        {
            kind: "remote browser",
            type: "real-browser",
            event: "addRemoteBrowser",
            button: "open modal to Add a Remote Browser",
            nameField: "#remote-browser-name",
            fields: { "#remote-browser-url": "ws://127.0.0.1:9" },
            expectChosen: selectedOption("#remote-browser"),
        },
        {
            kind: "proxy",
            type: "http",
            event: "addProxy",
            button: "Set Up Proxy",
            nameField: "#proxy-host",
            fields: { "input[type=number]": "8080" },
            expectChosen: async (page: Page, name: string) => {
                await expect(page.getByRole("radio", { name: new RegExp(`^${name}:8080`) })).toBeChecked();
            },
        },
        {
            kind: "notification",
            type: "http",
            event: "addNotification",
            button: "Set Up Notification",
            nameField: "#notification-name",
            fields: { "#webhook-url": "http://127.0.0.1:9/" },
            expectChosen: async (page: Page, name: string) => {
                await expect(
                    page.getByRole("checkbox", { name: /^(slow|chosen|closed) / }).and(page.locator(":checked"))
                ).toHaveCount(1);
                await expect(page.getByRole("checkbox", { name: new RegExp(`^${name} `) })).toBeChecked();
            },
        },
    ];
    for (const { kind, type, event, button, nameField, fields, expectChosen } of choices) {
        test(`a late reply does not choose a ${kind} in the monitor form`, async ({ page }) => {
            await page.goto("./add");
            await page.getByTestId("monitor-type-select").selectOption(type);
            if (kind === "remote browser") {
                await page.getByLabel("Use a Remote Browser").check();
            }
            const dialog = page.locator(".modal.show");
            const add = async (name: string) => {
                await page.getByRole("button", { name: button }).click();
                if (kind === "notification") {
                    await dialog.locator("#notification-type").selectOption("webhook");
                    await dialog.locator("#webhook-request-body").selectOption("json");
                }
                await dialog.locator(nameField).fill(name);
                for (const [field, value] of Object.entries(fields)) {
                    await dialog.locator(field).fill(value);
                }
                await dialog.getByRole("button", { name: "Save" }).click();
            };
            const addAndClose = async (name: string) => {
                const release = connection.hold(event);
                await add(name);
                await expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
                await dialog.getByRole("button", { name: "Close" }).click();
                await expect(dialog).toHaveCount(0);
                return release;
            };

            const releaseFirst = await addAndClose("slow");
            await add("chosen");
            await expect(dialog).toHaveCount(0);
            await expectChosen(page, "chosen");
            await releaseFirst();
            await expect(toast(page, "Saved.")).toHaveCount(2);
            await expectChosen(page, "chosen");

            // Also if the dialog is only closed.
            const releaseClosed = await addAndClose("closed");
            await releaseClosed();
            await expect(toast(page, "Saved.")).toHaveCount(3);
            await expectChosen(page, "chosen");
        });
    }

    test("a late reply leaves the next tag alone", async ({ page }) => {
        await createManualMonitor(page, "target");
        await page.goto("./settings/tags");
        const add = page.getByRole("button", { name: "Add New Tag" });
        const dialog = page.locator(".modal.show");
        const name = dialog.locator("#tag-name");
        const save = dialog.getByRole("button", { name: "Save" });
        const rows = page.locator(".tags-list-row");
        await add.click();
        await name.fill("other");
        await dialog.locator("#tag-color-hex").fill("#112233");
        await save.click();
        await expect(dialog).toHaveCount(0);
        await expect(rows).toHaveText([/other/]);

        await add.click();
        await name.fill("slow");
        await dialog.locator("#tag-color-hex").fill("#445566");
        await dialog.locator(".multiselect").last().click();
        await dialog.getByRole("option", { name: "target" }).click();
        const release = connection.hold("addTag");
        await save.click();
        await expect(save).toBeDisabled();
        await dialog.getByRole("button", { name: "Close" }).click();
        await expect(dialog).toHaveCount(0);

        await rows.filter({ hasText: "other" }).click();
        await expect(name).toHaveValue("other");
        await name.fill("other renamed");
        await expect(save).toBeEnabled();
        await release();
        await expect(rows.filter({ hasText: "slow" })).toContainText("1 Monitor");
        await expect.poll(() => connection.sent.filter((event) => event === "editTag").length).toBe(2);
        await page.waitForTimeout(500);
        await expect(name).toHaveValue("other renamed");
        await expect(dialog).toContainText("0 Monitors");
        await save.click();
        await expect(dialog).toHaveCount(0);
        await expect(rows).toHaveCount(2);
        await expect(rows.filter({ hasText: "other renamed" })).toContainText("0 Monitors");
        await expect(rows.filter({ hasText: "slow" })).toContainText("1 Monitor");
    });

    test("a tag is put on a monitor only once if the reply was lost", async ({ page }) => {
        await createManualMonitor(page, "tagged");
        await page.goto("./settings/tags");
        await page.getByRole("button", { name: "Add New Tag" }).click();
        const dialog = page.locator(".modal.show");
        const save = dialog.getByRole("button", { name: "Save" });
        await dialog.locator("#tag-name").fill("once");
        await dialog.locator("#tag-color-hex").fill("#112233");
        await dialog.locator(".multiselect").last().click();
        await dialog.getByRole("option", { name: "tagged" }).click();
        await expect(dialog.getByRole("group", { name: "1 Monitor" })).toHaveText("tagged");
        connection.lose("reply", "addMonitorTag");
        connection.withholdList();
        await save.click();
        await expectLost(page, tryAgain);
        await expect(save).toBeEnabled();
        await reconnect(page);
        await save.click();
        await expect(dialog).toHaveCount(0);
        expect(connection.sent.filter((event) => event === "addMonitorTag")).toHaveLength(1);
        expect(connection.sent.filter((event) => event === "addTag")).toHaveLength(1);
        await page.getByRole("link", { name: "Dashboard" }).first().click();
        await expect(page.getByTestId("monitor-list").getByText("once")).toHaveCount(1);
    });

    test("an API key that was never shown is explained", async ({ page }) => {
        await page.goto("./settings/api-keys");
        await page.getByRole("button", { name: "Add API Key" }).click();
        const dialog = page.locator(".modal.show");
        await dialog.locator("#name").fill("lost key");
        await dialog.getByLabel("Don't expire").check();
        connection.lose("reply", "addAPIKey");
        const generate = dialog.getByRole("button", { name: "Generate" });
        await generate.click();
        await expect(toast(page, "A key that was not shown has to be deleted and created again.")).toHaveCount(1, {
            timeout: 30_000,
        });
        await expect(generate).toBeEnabled();
        await expect(dialog.locator("#name")).toHaveValue("lost key");
        await reconnect(page);
        await dialog.getByRole("button", { name: "Close" }).click();
        await expect(page.getByText("lost key", { exact: true })).toHaveCount(1);
    });

    test("the API key dialog stays open until the reply with the key", async ({ page }) => {
        await page.goto("./settings/api-keys");
        await page.getByRole("button", { name: "Add API Key" }).click();
        const dialog = page.locator(".modal.show");
        const name = dialog.locator("#name");
        await name.fill("slow key");
        await dialog.getByLabel("Don't expire").check();
        const release = connection.hold("addAPIKey");
        await dialog.getByRole("button", { name: "Generate" }).click();
        await expect(dialog.getByRole("button", { name: "Close" })).toBeDisabled();
        await name.press("Escape");
        await page.waitForTimeout(500);
        await expect(name).toHaveValue("slow key");
        await release();
        await expect(dialog).toContainText("Key Added");
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
    });

    test("the API key dialog that waits for the reply before it has opened stays open", async ({ page }) => {
        await page.goto("./settings/api-keys");
        const add = page.getByRole("button", { name: "Add API Key" });
        await expect(add).toBeEnabled();
        await page.addStyleTag({
            content: ".modal.fade, .modal-backdrop.fade { transition-duration: 3s !important; }",
        });
        const release = connection.hold("addAPIKey");
        // Everything during the fade. The button that is turned off loses the focus to the page.
        await add.evaluate(async (button: HTMLElement) => {
            const name = document.querySelector<HTMLInputElement>("#name")!;
            const steps = [
                () => button.click(),
                () => {
                    name.value = "early key";
                    name.dispatchEvent(new Event("input"));
                    name.form!.querySelector<HTMLElement>('input[type="checkbox"]')!.click();
                },
                () => name.form!.requestSubmit(),
                () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
            ];
            for (const step of steps) {
                step();
                await new Promise((resolve) => {
                    setTimeout(resolve, 50);
                });
            }
        });
        const dialog = page.locator(".modal.show");
        await expect(dialog).toBeFocused({ timeout: 15_000 });
        await page.waitForTimeout(500);
        await expect(dialog.locator("#name")).toHaveValue("early key");
        await release();
        await expect(dialog.filter({ hasText: "Key Added" })).toHaveCount(1, { timeout: 15_000 });
    });

    test("a changed password whose reply was lost works at the next login", async ({ page }) => {
        const message =
            "The connection was lost. The new password may already be saved. If the login fails, try the old one.";
        await page.goto("./settings/security");
        await page.locator("#current-password").fill("admin123");
        await page.getByLabel("New Password", { exact: true }).fill("changed456");
        await page.getByLabel("Repeat New Password").fill("changed456");
        connection.lose("reply", "changePassword");
        await page.getByRole("button", { name: "Update Password" }).click();
        await expectAfterPassword(toast(page, message));
        await reconnect(page);
        // The new password ends the old login.
        await page.getByPlaceholder("Username").fill("admin");
        await page.getByPlaceholder("Password", { exact: true }).fill("changed456");
        await page.getByRole("button", { name: "Log in" }).click();
        await expectAfterPassword(page.getByRole("button", { name: "Update Password" }));
    });

    test("the 2FA dialog can be used again", async ({ page }) => {
        await page.goto("./settings/security");
        await page.getByRole("button", { name: "2FA Settings" }).click();
        const dialog = page.getByRole("dialog").filter({ hasText: "Set Up 2FA" });
        await dialog.getByLabel("Current Password").fill("admin123");
        connection.lose("request", "prepare2FA");
        await dialog.getByRole("button", { name: "Enable 2FA" }).click();
        await expectLost(page, tryAgain);
        await expect(dialog.getByRole("button", { name: "Close" })).toBeEnabled();
        await reconnect(page);
        await dialog.getByRole("button", { name: "Enable 2FA" }).click();
        await expectAfterPassword(dialog.getByRole("button", { name: "Show URI" }));
    });
});
