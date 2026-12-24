import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createManualMonitor, login, restoreSqliteSnapshot } from "../util-test";

interface Item {
    id?: number;
    name?: string;
    type?: string;
    url?: string;
    remote_browser?: number;
    docker_host?: number;
    docker_container?: string;
    parent?: number;
    active?: boolean;
    status?: string;
    expires?: null;
    createdDate?: string;
}

/** A reply with one monitor, or a list by ID. */
interface Payload {
    monitor?: Item;
    [id: number]: Item;
}

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args: Array<Payload>;
}

const missing = 999;

/** Lets a test change what the server sends, to show the page something that no longer exists. */
async function changeServerFrames(page: Page, change: (frame: Frame, requests: Map<string, string>) => void) {
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        const requests = new Map<string, string>();
        socket.onMessage((data) => {
            const frame: Frame = JSON.parse(String(data));
            if (frame.id && frame.event) {
                requests.set(frame.id, frame.event);
            }
            server.send(data);
        });
        server.onMessage((data) => {
            const frame: Frame = JSON.parse(String(data));
            change(frame, requests);
            socket.send(JSON.stringify(frame));
        });
    });
}

/** Makes the edit page load the monitor with other values once, as an old database may hold them. */
async function changeLoadedMonitor(page: Page, values: Item) {
    let changed = false;
    await changeServerFrames(page, (frame, requests) => {
        const [reply] = frame.args ?? [];
        if (!changed && frame.type === "reply" && requests.get(frame.id ?? "") === "getMonitor") {
            changed = true;
            Object.assign(reply.monitor!, values);
        }
    });
}

const remoteBrowserField = "label[for='remote-browser'] + .input-group";

async function addRemoteBrowser(page: Page) {
    await page.locator(`${remoteBrowserField} button`).click();
    const modal = page.locator(".modal.show");
    await modal.locator("#remote-browser-name").fill("New browser");
    await modal.locator("#remote-browser-url").fill("ws://127.0.0.1:9");
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
    // Saving the monitor shows the same message.
    await page.getByText("Saved.").click();
    await expect(page.getByText("Saved.")).toHaveCount(0);
    await page.locator(`${remoteBrowserField} select`).selectOption({ label: "New browser" });
}

async function addDockerHost(page: Page) {
    await page.locator("#docker-host + button").click();
    const modal = page.locator(".modal.show");
    await modal.locator("#docker-name").fill("New host");
    await modal.locator("#docker-type").selectOption("tcp");
    await modal.locator("#docker-daemon").fill("http://127.0.0.1:9");
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
    await page.locator("#docker-host").selectOption({ label: "New host" });
}

test.describe("Refused changes", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./dashboard");
        await login(page);
    });

    for (const choice of ["another type", "no remote browser", "another remote browser"]) {
        test(`a monitor with a missing remote browser can be saved with ${choice}`, async ({ page }) => {
            const values = { type: "real-browser", url: "http://127.0.0.1:9/", remote_browser: missing };
            await changeLoadedMonitor(page, values);
            await createManualMonitor(page, "stale browser");
            const id = new URL(page.url()).pathname.split("/").pop();
            await page.goto(`./edit/${id}`);

            const toggle = page.getByLabel("Use a Remote Browser");
            const remoteBrowser = page.locator(`${remoteBrowserField} select`);
            await expect(toggle).toBeChecked();
            await expect(remoteBrowser).toBeVisible();
            expect(await remoteBrowser.evaluate((element: HTMLSelectElement) => element.selectedIndex)).toBe(-1);

            await page.getByTestId("save-button").click();
            await expect(page.getByText("Remote browser not found")).toBeVisible();

            if (choice === "another type") {
                await page.getByTestId("monitor-type-select").selectOption("manual");
            } else if (choice === "no remote browser") {
                await toggle.uncheck();
            } else {
                await addRemoteBrowser(page);
            }
            await page.getByTestId("save-button").click();
            await expect(page.getByText("Saved.")).toBeVisible();
        });
    }

    test("a monitor with a missing Docker host can be saved with another type", async ({ page }) => {
        await changeLoadedMonitor(page, { type: "docker", docker_container: "web", docker_host: missing });
        await createManualMonitor(page, "stale host");
        const id = new URL(page.url()).pathname.split("/").pop();
        await page.goto(`./edit/${id}`);
        await expect(page.locator("#docker-host")).toBeVisible();

        await page.getByTestId("save-button").click();
        await expect(page.getByText("docker host not found")).toBeVisible();

        await page.getByTestId("monitor-type-select").selectOption("manual");
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.")).toBeVisible();
    });

    for (const { type, values, choose, field, chosen } of [
        {
            type: "real-browser",
            values: { url: "http://127.0.0.1:9/" },
            choose: addRemoteBrowser,
            field: `${remoteBrowserField} select`,
            chosen: "New browser",
        },
        {
            type: "docker",
            values: { docker_container: "web" },
            choose: addDockerHost,
            field: "#docker-host",
            chosen: "New host",
        },
    ]) {
        test(`a refused save as another type keeps what was chosen for ${type}`, async ({ page }) => {
            await changeLoadedMonitor(page, { type, ...values, parent: missing });
            await createManualMonitor(page, "refused");
            const id = new URL(page.url()).pathname.split("/").pop();
            await page.goto(`./edit/${id}`);
            await expect(page.locator(field)).toBeVisible({ visible: type === "docker" });
            if (type === "real-browser") {
                await page.getByLabel("Use a Remote Browser").check();
            }
            await choose(page);

            await page.getByTestId("monitor-type-select").selectOption("manual");
            await page.getByTestId("save-button").click();
            await expect(page.getByText("Invalid Monitor Group")).toBeVisible();

            await page.getByTestId("monitor-type-select").selectOption(type);
            await expect(page.locator(field).locator("option:checked")).toHaveText(chosen);
        });
    }

    for (const action of ["Disable", "Enable", "Delete"]) {
        test(`${action} shows the refusal for an API key that is gone, and corrects the list`, async ({ page }) => {
            let changed = false;
            await changeServerFrames(page, (frame) => {
                if (!changed && frame.event === "apiKeyList") {
                    changed = true;
                    const active = action !== "Enable";
                    const status = active ? "active" : "inactive";
                    const ghost = { id: missing, name: "Gone key", active, status, expires: null, createdDate: "" };
                    frame.args = [{ [missing]: ghost }];
                }
            });
            await page.goto("./settings/api-keys");
            await expect(page.getByText("Gone key")).toBeVisible();
            await page.getByRole("button", { name: action, exact: true }).click();
            if (action !== "Enable") {
                await page.locator(".modal.show").getByRole("button", { name: "Yes" }).click();
            }
            await expect(page.getByText("You do not own this API key.")).toBeVisible();
            await expect(page.getByText("Gone key")).toBeHidden();
        });
    }

    test("deleting a monitor that is gone shows the refusal and corrects the list", async ({ page }) => {
        const errors: Array<string> = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await createManualMonitor(page, "kept");
        await changeServerFrames(page, (frame) => {
            if (frame.event === "monitorList") {
                const [list] = frame.args;
                const [kept] = Object.values(list);
                list[missing] = { ...kept, id: missing, name: "Gone monitor" };
            }
        });
        await page.goto(`./dashboard/${missing}`);
        await expect(page.getByRole("heading", { name: "Gone monitor" })).toBeVisible();
        await page.getByRole("button", { name: "Delete", exact: true }).click();
        await page.locator(".modal.show").getByRole("button", { name: "Yes" }).click();
        await expect(page.getByText("You do not own this monitor.")).toBeVisible();
        await expect(page.getByText("Gone monitor")).toHaveCount(0);
        await expect(page.getByTestId("monitor-list").getByText("kept")).toBeVisible();
        expect(errors).toEqual([]);
    });
});
