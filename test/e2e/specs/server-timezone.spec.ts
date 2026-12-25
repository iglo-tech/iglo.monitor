import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args?: Array<{
        serverTimezone?: string;
        isServerTimezoneFromEnvironment?: boolean;
        data?: { serverTimezone?: string };
    }>;
}

/**
 * Shows the page a stored timezone that the page itself cannot save, until the page saves another one. With a timezone
 * from the environment, the server reports that one as the one in use. Returns the timezones that the page saves.
 */
async function storeTimezone(page: Page, timezone: string, environmentTimezone?: string) {
    const saved: Array<string | undefined> = [];
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        const requests = new Map<string, string>();
        let isStored = true;
        socket.onMessage((data) => {
            const { id, event, args }: Frame = JSON.parse(String(data));
            requests.set(id ?? "", event ?? "");
            if (event === "setSettings") {
                isStored = false;
                saved.push(args?.[0]?.serverTimezone);
            }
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
            if (environmentTimezone && event === "info" && payload) {
                payload.serverTimezone = environmentTimezone;
                payload.isServerTimezoneFromEnvironment = true;
            }
            socket.send(JSON.stringify(frame));
        });
    });
    return saved;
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

test("a timezone from the environment is shown, cannot be changed, and does not replace the stored one", async ({
    page,
}) => {
    const saved = await storeTimezone(page, "Europe/Warsaw", "+05:30");
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/general");
    const select = page.getByLabel("Server Timezone");
    await expect(select).toHaveValue("+05:30");
    await expect(select).toBeDisabled();
    await expect(select).toHaveAccessibleDescription(/environment variable TZ of the server sets this timezone/);
    await expect(page.getByRole("alert").filter({ hasText: "Set the environment variable TZ" })).toBeVisible();

    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();
    expect(saved).toHaveLength(1);
    expect(saved).not.toContain("+05:30");
});
