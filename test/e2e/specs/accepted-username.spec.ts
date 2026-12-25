import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

const encode = (value: Record<string, string>) => Buffer.from(JSON.stringify(value)).toString("base64url");

test("shows the account that the server accepted if another tab stores a different token meanwhile", async ({
    page,
    context,
}) => {
    await restoreSqliteSnapshot();
    await page.goto("./dashboard");
    await login(page);
    const otherTab = await context.newPage();
    await otherTab.goto("./dashboard");
    const otherToken = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ username: "other" })}.signature`;

    let isAccepted = false;
    await page.routeWebSocket(/\/ws$/, (socket) => {
        const server = socket.connectToServer();
        const logins = new Set<string>();
        socket.onMessage((data) => {
            const { id, event } = JSON.parse(String(data));
            if (event === "loginByToken") {
                logins.add(id);
            }
            server.send(data);
        });
        server.onMessage(async (data) => {
            const { type, id } = JSON.parse(String(data));
            if (type === "reply" && logins.has(id)) {
                await otherTab.evaluate((token) => localStorage.setItem("token", token), otherToken);
                isAccepted = true;
            }
            socket.send(data);
        });
    });
    await page.reload();
    await expect(page.getByRole("link", { name: "Add New Monitor" })).toBeVisible();
    expect(isAccepted).toBe(true);
    await expect(page.locator(".profile-pic")).toHaveText("A");
    await page.locator(".profile-pic").click();
    await expect(page.locator(".dropdown-menu strong", { hasText: "admin" })).toBeVisible();
});
