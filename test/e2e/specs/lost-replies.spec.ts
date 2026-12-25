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
}

/** Closes the connection instead of the next request with this event, or instead of its reply. */
async function interceptConnection(page: Page) {
    const next: NextLoss = {};
    const sent: Array<string> = [];
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        let lostID: string | undefined;
        const closeBoth = () => {
            void socket.close();
            void server.close();
        };
        socket.onMessage((data) => {
            const { event, id } = JSON.parse(String(data));
            if (event === next.event) {
                next.event = undefined;
                if (next.lost === "request") {
                    closeBoth();
                    return;
                }
                lostID = id;
            }
            sent.push(event);
            server.send(data);
        });
        server.onMessage((data) => {
            const { type, id } = JSON.parse(String(data));
            if (type === "reply" && id !== undefined && id === lostID) {
                closeBoth();
            } else {
                socket.send(data);
            }
        });
    });
    return {
        sent,
        lose: (lost: "request" | "reply", event: string) => {
            Object.assign(next, { event, lost });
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

        connection.lose("request", "addMonitorTag");
        await save.click();
        await expectLost(page, checkList);
        await expect(save).toBeEnabled();
        await reconnect(page);
        await expect(names(page, "after")).toHaveCount(1);
        await expect(formTags(page)).toHaveText(["late tag"]);

        await save.click();
        await expect(toast(page, "Saved.")).toHaveCount(1);
        await expect(page.getByTestId("monitor-list").getByText("late tag")).toHaveCount(1);
        await expect(formTags(page)).toHaveText(["late tag"]);
        expect(connection.sent.filter((event) => event === "addTag")).toHaveLength(1);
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
        connection.lose("reply", "addMonitorTag");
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
