import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args?: Array<{ serverTimezone?: string; data?: { serverTimezone?: string } }>;
}

/** Shows the page a stored timezone that the page itself cannot save, until the page saves another one. */
async function storeTimezone(page: Page, timezone: string) {
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        const requests = new Map<string, string>();
        let isStored = true;
        socket.onMessage((data) => {
            const { id, event }: Frame = JSON.parse(String(data));
            requests.set(id ?? "", event ?? "");
            isStored &&= event !== "setSettings";
            server.send(data);
        });
        server.onMessage((data) => {
            const frame: Frame = JSON.parse(String(data));
            const [payload] = frame.args ?? [];
            const event = frame.type === "reply" ? requests.get(frame.id ?? "") : frame.event;
            const target = event === "getSettings" ? payload?.data : event === "info" ? payload : undefined;
            if (isStored && target) {
                target.serverTimezone = timezone;
            }
            socket.send(JSON.stringify(frame));
        });
    });
}

const warning = "The daily cleanup of old data runs in UTC, because it cannot use the server timezone +05:30.";

test.beforeEach(async () => {
    await restoreSqliteSnapshot();
});

test("the settings show an offset that the cleanup cannot use, until another timezone is saved", async ({ page }) => {
    await storeTimezone(page, "+05:30");
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/general");
    const select = page
        .locator("select")
        .filter({ has: page.locator("option[value='UTC']") })
        .last();
    await expect(select).toHaveValue("+05:30");
    await expect(page.getByRole("alert").filter({ hasText: warning })).toBeVisible();

    await select.selectOption("UTC");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("alert").filter({ hasText: warning })).toBeHidden();
    await expect(select).toHaveValue("UTC");
});

test("the settings show an offset that the cleanup can use without a warning", async ({ page }) => {
    await storeTimezone(page, "+02:00");
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/general");
    await expect(page.locator("select").filter({ has: page.locator("option[value='+02:00']") })).toHaveValue("+02:00");
    await expect(page.getByRole("alert").filter({ hasText: "The daily cleanup" })).toBeHidden();
});
