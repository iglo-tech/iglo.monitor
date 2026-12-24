import { expect, test } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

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

    // The maintenance page asks only after an earlier answer, so there the login is held until it has asked.
    for (const { path, ready, loginAfter } of [
        { path: "/edit/1", ready: "friendly-name-input", loginAfter: null },
        { path: "/maintenance/edit/999999", ready: null, loginAfter: "getMaintenance" },
    ]) {
        test(`loads ${path} after the login when it was asked for while the connection was down`, async ({ page }) => {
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
                    let asked = loginAfter === null;
                    const logins: Array<string | Buffer> = [];
                    socket.onMessage((message) => {
                        const { event } = JSON.parse(String(message));
                        if (!asked && event === "loginByToken") {
                            logins.push(message);
                            return;
                        }
                        server.send(message);
                        if (event === loginAfter) {
                            asked = true;
                            for (const login of logins.splice(0)) {
                                server.send(login);
                            }
                        }
                    });
                    for (const message of queued.splice(0)) {
                        server.send(message);
                    }
                });
            });
            await page.goto("./add");
            await page.getByTestId("monitor-type-select").selectOption("http");
            await page.getByTestId("url-input").fill("http://127.0.0.1:9");
            await page.getByTestId("save-button").click();
            await page.waitForURL("**/dashboard/*");

            down = true;
            await sockets.at(-1)?.close();
            await expect.poll(() => waiting.length, { timeout: 15_000 }).toBe(1);
            await page.evaluate((to) => {
                history.pushState({}, "", to);
                dispatchEvent(new PopStateEvent("popstate"));
            }, path);
            await expect(page.locator("main h1")).toBeVisible();
            waiting[0]?.();

            if (ready) {
                await expect(page.getByTestId(ready)).toHaveValue("127.0.0.1");
                await expect(page.getByRole("status")).toHaveCount(0);
            } else {
                await expect(page.getByRole("status")).toHaveText("Maintenance not found.");
            }
        });
    }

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
