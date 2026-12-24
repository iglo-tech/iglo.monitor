import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

/** Cuts the connection on demand. The next one reaches the server only when the test lets it. */
async function controlConnection(page: Page) {
    const sockets: Array<{ close: () => Promise<void> }> = [];
    const waiting: Array<() => void> = [];
    let down = false;
    await page.routeWebSocket(/\/ws$/, (socket) => {
        sockets.push(socket);
        if (!down) {
            socket.connectToServer();
            return;
        }
        // What the page sends reaches the server before its login, as from the queue of a lost connection.
        const queued: Array<string | Buffer> = [];
        socket.onMessage((message) => queued.push(message));
        waiting.push(() => {
            const server = socket.connectToServer();
            socket.onMessage((message) => server.send(message));
            for (const message of queued.splice(0)) {
                server.send(message);
            }
        });
    });
    return {
        async cut() {
            down = true;
            await sockets.at(-1)?.close();
            await expect.poll(() => waiting.length, { timeout: 15_000 }).toBe(1);
        },
        restore: () => {
            down = false;
            waiting[0]?.();
        },
    };
}

async function open(page: Page, path: string) {
    await page.evaluate((to) => {
        history.pushState({}, "", to);
        dispatchEvent(new PopStateEvent("popstate"));
    }, path);
    await expect(page.locator("main h1")).toBeVisible();
}

async function addMonitor(page: Page, name: string) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("http");
    await page.getByTestId("friendly-name-input").fill(name);
    await page.getByTestId("url-input").fill("http://127.0.0.1:9");
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

test.describe("Pages of something that does not exist", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./add");
        await expect(page.getByPlaceholder("Username").or(page.getByTestId("monitor-type-select"))).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }
    });

    for (const { path, message } of [
        { path: "./edit/999999", message: "Monitor not found." },
        { path: "./clone/999999", message: "Monitor not found." },
        { path: "./maintenance/edit/999999", message: "Maintenance not found." },
        { path: "./maintenance/clone/999999", message: "Maintenance not found." },
        { path: "./dashboard/999999", message: "Monitor not found." },
    ]) {
        test(`${path} says so and offers no form`, async ({ page }) => {
            const errors: Array<string> = [];
            page.on("pageerror", (error) => errors.push(error.message));

            await page.goto(path);

            await expect(page.getByRole("status")).toHaveText(message);
            await expect(page.locator("main h1")).toBeVisible();
            await expect(page.getByRole("main").getByRole("link", { name: /^(Dashboard|Maintenance)$/ })).toBeVisible();
            await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
            expect(errors).toEqual([]);
        });
    }

    test("does not say that a monitor is missing before the monitor list has arrived", async ({ page }) => {
        const held: Array<() => void> = [];
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            server.onMessage((message) => {
                if (JSON.parse(String(message)).event === "monitorList") {
                    held.push(() => socket.send(message));
                } else {
                    socket.send(message);
                }
            });
        });
        await page.goto("./dashboard/999999");
        await expect.poll(() => held.length).toBe(1);
        const message = page.getByText("Monitor not found.");
        await expect(message).toHaveCount(0);

        held[0]?.();
        await expect(message).toBeVisible();
    });

    test("waits for the new monitor list after a reconnect and after a logout", async ({ page }) => {
        const sockets: Array<{ close: () => Promise<void> }> = [];
        let hold = false;
        const held: Array<() => void> = [];
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            sockets.push(socket);
            server.onMessage((message) => {
                if (hold && JSON.parse(String(message)).event === "monitorList") {
                    held.push(() => socket.send(message));
                } else {
                    socket.send(message);
                }
            });
        });
        await page.goto("./dashboard/999999");
        const message = page.getByText("Monitor not found.");
        await expect(message).toBeVisible();

        hold = true;
        await sockets.at(-1)?.close();
        await expect.poll(() => held.length, { timeout: 15_000 }).toBe(1);
        await expect(message).toHaveCount(0);
        held[0]?.();
        await expect(message).toBeVisible();

        await page.locator(".dropdown-profile-pic .nav-link").click();
        await page.getByRole("button", { name: "Log out" }).click();
        await login(page);
        await expect.poll(() => held.length, { timeout: 15_000 }).toBe(2);
        await expect(message).toHaveCount(0);
        held[1]?.();
        await expect(message).toBeVisible();
    });

    test("loads the edit page after the login when it was asked for while the connection was down", async ({
        page,
    }) => {
        const connection = await controlConnection(page);
        await addMonitor(page, "affected");

        await connection.cut();
        await open(page, "/edit/1");
        connection.restore();

        await expect(page.getByTestId("friendly-name-input")).toHaveValue("affected");
        await expect(page.getByRole("status")).toHaveCount(0);
    });

    for (const { form, title, saved } of [
        { form: "edit", title: "window", saved: 1 },
        { form: "clone", title: "Clone of window", saved: 2 },
    ]) {
        test(`keeps the affected monitors on ${form} of a maintenance opened while the connection was down`, async ({
            page,
        }) => {
            const errors: Array<string> = [];
            page.on("pageerror", (error) => errors.push(error.message));
            const connection = await controlConnection(page);
            await addMonitor(page, "affected");
            await page.goto("./add-maintenance");
            await page.locator("#name").fill("window");
            await page.locator(".multiselect", { has: page.locator("#affected_monitors") }).click();
            await page.getByRole("option", { name: "affected" }).click();
            await page.locator("#strategy").selectOption("manual");
            await page.locator("#monitor-submit-btn").click();
            await page.waitForURL("**/maintenance");

            await connection.cut();
            await open(page, `/maintenance/${form}/1`);
            connection.restore();

            const selected = page.locator(".multiselect__tag");
            await expect(page.locator("#name")).toHaveValue(title);
            await expect(selected).toHaveText(["affected"]);
            await page.locator("#monitor-submit-btn").click();
            await page.waitForURL("**/maintenance");
            await page.goto(`./maintenance/edit/${saved}`);
            await expect(page.locator("#name")).toHaveValue(title);
            await expect(selected).toHaveText(["affected"]);
            expect(errors).toEqual([]);
        });
    }

    test("keeps what was typed on a new maintenance while the connection was down", async ({ page }) => {
        const connection = await controlConnection(page);
        await addMonitor(page, "affected");

        await connection.cut();
        await open(page, "/add-maintenance");
        await page.locator("#name").fill("typed while down");
        connection.restore();

        await page.locator(".multiselect", { has: page.locator("#affected_monitors") }).click();
        await page.getByRole("option", { name: "affected" }).click();
        await expect(page.locator("#name")).toHaveValue("typed while down");
    });

    test("takes no input on a maintenance until its monitors have arrived, also after a lost connection", async ({
        page,
    }) => {
        const sockets: Array<{ close: () => Promise<void> }> = [];
        const held: Array<() => void> = [];
        let hold = false;
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            sockets.push(socket);
            socket.onMessage((message) => {
                if (hold && JSON.parse(String(message)).event === "getMonitorMaintenance") {
                    held.push(() => server.send(message));
                } else {
                    server.send(message);
                }
            });
        });
        await addMonitor(page, "affected");
        await page.goto("./add-maintenance");
        await page.locator("#name").fill("window");
        await page.locator(".multiselect", { has: page.locator("#affected_monitors") }).click();
        await page.getByRole("option", { name: "affected" }).click();
        await page.locator("#strategy").selectOption("manual");
        await page.locator("#monitor-submit-btn").click();
        await page.waitForURL("**/maintenance");

        hold = true;
        await page.goto("./maintenance/edit/1");
        const title = page.locator("#name");
        const busy = page.locator("[aria-busy]");
        await expect(title).toHaveValue("window");
        await expect(busy).toHaveAttribute("aria-busy", "true");
        await expect(page.getByRole("status")).toHaveText("Loading...");
        await title.click({ force: true });
        await page.keyboard.type("typed early");
        await expect(title).toHaveValue("window");

        await expect.poll(() => held.length).toBe(1);
        hold = false;
        await sockets.at(-1)?.close();

        await expect(busy).toHaveAttribute("aria-busy", "false", { timeout: 15_000 });
        await expect(page.locator(".multiselect__tag")).toHaveText(["affected"]);
        await title.fill("changed");
        await expect(title).toHaveValue("changed");
    });

    test("shows the error and no form when the affected monitors cannot be loaded", async ({ page }) => {
        const asked = new Set<string>();
        let fail = false;
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            socket.onMessage((message) => {
                const frame = JSON.parse(String(message));
                if (fail && frame.event === "getMonitorMaintenance") {
                    asked.add(frame.id);
                }
                server.send(message);
            });
            server.onMessage((message) => {
                const frame = JSON.parse(String(message));
                if (frame.type === "reply" && asked.has(frame.id)) {
                    frame.args = [{ ok: false, msg: "The monitors could not be read" }];
                }
                socket.send(JSON.stringify(frame));
            });
        });
        await addMonitor(page, "affected");
        await page.goto("./add-maintenance");
        await page.locator("#name").fill("window");
        await page.locator(".multiselect", { has: page.locator("#affected_monitors") }).click();
        await page.getByRole("option", { name: "affected" }).click();
        await page.locator("#strategy").selectOption("manual");
        await page.locator("#monitor-submit-btn").click();
        await page.waitForURL("**/maintenance");

        fail = true;
        await page.goto("./maintenance/edit/1");

        await expect(page.getByRole("status")).toHaveText("The monitors could not be read");
        await expect(page.locator("#name")).toHaveCount(0);
        await expect(page.locator("#monitor-submit-btn")).toHaveCount(0);
        await expect(page.getByRole("main").getByRole("link", { name: "Maintenance" })).toBeVisible();
    });

    test("says that a maintenance is missing when it was asked for while the connection was down", async ({ page }) => {
        const connection = await controlConnection(page);
        await page.goto("./add");
        await expect(page.getByTestId("monitor-type-select")).toBeVisible();

        await connection.cut();
        await open(page, "/maintenance/edit/999999");
        connection.restore();

        await expect(page.getByRole("status")).toHaveText("Maintenance not found.");
    });

    test("closes the low interval question when the monitor turns out to be missing", async ({ page }) => {
        const sent: Array<string> = [];
        const held: Array<() => void> = [];
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            socket.onMessage((message) => {
                const { event } = JSON.parse(String(message));
                sent.push(event);
                if (event === "getMonitor") {
                    held.push(() => server.send(message));
                } else {
                    server.send(message);
                }
            });
        });
        await page.goto("./clone/999999");
        await expect.poll(() => held.length).toBe(1);
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.locator("#url").fill("http://127.0.0.1:9");
        await page.locator("#maxRetries").fill("1");
        await page.locator("#maxRedirects").fill("1");
        await page.locator("#interval").fill("5");
        await page.getByTestId("save-button").click();
        const question = page.getByRole("button", { name: "Confirm" });
        await expect(question).toBeVisible();

        held[0]?.();

        await expect(page.getByText("Monitor not found.")).toBeVisible();
        await expect(question).toBeHidden();
        await expect(page.locator("body")).not.toHaveClass(/modal-open/);
        expect(sent).not.toContain("add");
    });

    test("shows the form again after leaving the message", async ({ page }) => {
        await page.goto("./edit/999999");
        await expect(page.getByRole("status")).toHaveText("Monitor not found.");

        await page.getByRole("link", { name: "Add New Monitor" }).click();

        await expect(page.getByTestId("monitor-type-select")).toBeVisible();
        await expect(page.getByRole("status")).toHaveCount(0);
    });
});
