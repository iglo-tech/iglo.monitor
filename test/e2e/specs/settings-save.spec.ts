import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

test.beforeEach(async () => {
    await restoreSqliteSnapshot();
});

test("a save keeps what another tab has changed since the page was opened", async ({ page, context }) => {
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/monitor-history");
    const history = page.locator("#keepDataPeriodDays");
    // What the server uses while nothing is stored.
    await expect(history).toHaveValue("365");

    const older = await context.newPage();
    await older.goto("./settings/general");
    const baseURL = older.getByPlaceholder("https://", { exact: true });
    // The page has loaded the settings.
    await expect(older.locator("select").last()).toHaveValue(/./);

    await history.fill("42");
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.getByText("Saved.")).toBeVisible();

    await baseURL.fill("https://monitor.test");
    await older.getByRole("button", { name: "Save" }).click();
    await expect(older.getByText("Saved.")).toBeVisible();

    await page.reload();
    await expect(history).toHaveValue("42");
    await page.goto("./settings/general");
    await expect(page.getByPlaceholder("https://", { exact: true })).toHaveValue("https://monitor.test");
});

interface StoredSettings {
    disableAuth?: boolean;
    keepDataPeriodDays?: number;
    primaryBaseURL?: string;
}

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args?: Array<StoredSettings & { data?: StoredSettings }>;
}

/**
 * Records what the page saves. After `hold`, the replies to this event wait for `release`.
 * @param stored Settings that the page finds stored at first
 * @param isServerSpared Answers the saves here, so that they do not reach the server
 */
async function interceptSettings(page: Page, stored: StoredSettings = {}, isServerSpared = false) {
    const saved: Array<StoredSettings | undefined> = [];
    const held: Array<() => void> = [];
    let heldEvent: string | null = null;
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        const requests = new Map<string, string>();
        socket.onMessage((data) => {
            const { id, event, args }: Frame = JSON.parse(String(data));
            requests.set(id ?? "", event ?? "");
            if (event === "setSettings") {
                saved.push(args?.[0]);
                if (isServerSpared) {
                    socket.send(
                        JSON.stringify({ type: "reply", id, args: [{ ok: true, msg: "Saved.", msgi18n: true }] })
                    );
                    return;
                }
            }
            server.send(data);
        });
        server.onMessage((data) => {
            const frame: Frame = JSON.parse(String(data));
            const event = frame.type === "reply" ? requests.get(frame.id ?? "") : undefined;
            const settings = frame.args?.[0]?.data;
            if (event === "getSettings" && settings && saved.length === 0) {
                Object.assign(settings, stored);
            }
            const send = () => socket.send(JSON.stringify(frame));
            if (event !== undefined && event === heldEvent) {
                held.push(send);
            } else {
                send();
            }
        });
    });
    return {
        saved,
        held,
        hold(event: string) {
            heldEvent = event;
        },
        release() {
            heldEvent = null;
            for (const send of held.splice(0)) {
                send();
            }
        },
    };
}

for (const event of ["setSettings", "getSettings"]) {
    test(`a value that is changed back before the reply to ${event} is saved`, async ({ page }) => {
        const settings = await interceptSettings(page, { keepDataPeriodDays: 365 });
        await page.goto("./dashboard");
        await login(page);
        await page.goto("./settings/monitor-history");
        const history = page.locator("#keepDataPeriodDays");
        const save = page.getByRole("button", { name: "Save" });
        await expect(history).toHaveValue("365");

        settings.hold(event);
        await history.fill("42");
        await save.click();
        await expect.poll(() => settings.held.length).toBe(1);
        await history.fill("365");
        await save.click();
        await expect.poll(() => settings.held.length).toBe(2);
        expect(settings.saved).toEqual([{ keepDataPeriodDays: 42 }, { keepDataPeriodDays: 365 }]);
        settings.release();

        await expect(history).toHaveValue("365");
        await page.reload();
        await expect(history).toHaveValue("365");
    });
}

test("a late reply keeps what was edited since the save", async ({ page }) => {
    const settings = await interceptSettings(page);
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/general");
    const baseURL = page.getByPlaceholder("https://", { exact: true });
    const save = page.getByRole("button", { name: "Save" });
    await expect(page.locator("select").last()).toHaveValue(/./);

    settings.hold("getSettings");
    await baseURL.fill("https://first.test");
    await save.click();
    await expect.poll(() => settings.held.length).toBe(1);
    await baseURL.fill("https://second.test");
    settings.release();
    // The next save compares with the reply, so its content shows that the reply has arrived.
    await save.click();
    await expect.poll(() => settings.saved.length).toBe(2);
    expect(settings.saved[1]).toEqual({ primaryBaseURL: "https://second.test" });

    await page.reload();
    await expect(baseURL).toHaveValue("https://second.test");
});

test("authentication that is enabled again before the settings are loaded is saved", async ({ page }) => {
    // The page reloads right after the second save, and Playwright would lose that save on its way to the server.
    const settings = await interceptSettings(page, { disableAuth: false }, true);
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/security");
    await page.getByRole("button", { name: "Disable Auth" }).click();
    await page.locator("#current-password2").fill("admin123");

    settings.hold("getSettings");
    await page.getByRole("button", { name: "I understand, please disable" }).click();
    await expect.poll(() => settings.held.length).toBe(1);
    await page.getByRole("button", { name: "Enable Auth" }).click();
    await expect.poll(() => settings.saved).toEqual([{ disableAuth: true }, { disableAuth: false }]);
});
