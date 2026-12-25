import { expect, test } from "@playwright/test";
import type { Page, WebSocketRoute } from "@playwright/test";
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
    const answered: Array<string> = [];
    let connection: WebSocketRoute | undefined;
    let heldEvent: string | null = null;
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        connection = socket;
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
                answered.push(event ?? "");
            }
        });
    });
    return {
        saved,
        held,
        /** How many requests of this kind the page has an answer to. */
        answers: (event: string) => answered.filter((name) => name === event).length,
        /** Breaks the connection, so that the held replies never arrive. */
        async lose() {
            heldEvent = null;
            held.length = 0;
            await connection?.close();
        },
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

test("a save that is repeated after a lost connection does not come back later", async ({ page, context }) => {
    const settings = await interceptSettings(page);
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/monitor-history");
    const history = page.locator("#keepDataPeriodDays");
    const save = page.getByRole("button", { name: "Save" });
    await expect(history).toHaveValue("365");

    settings.hold("setSettings");
    await history.fill("42");
    await save.click();
    await expect.poll(() => settings.held.length).toBe(1);
    const logins = settings.answers("loginByToken");
    await settings.lose();
    await expect.poll(() => settings.answers("loginByToken"), { timeout: 15_000 }).toBeGreaterThan(logins);

    const loads = settings.answers("getSettings");
    await save.click();
    await expect.poll(() => settings.answers("getSettings")).toBeGreaterThan(loads);
    expect(settings.saved).toEqual([{ keepDataPeriodDays: 42 }, { keepDataPeriodDays: 42 }]);

    const other = await context.newPage();
    await other.goto("./settings/monitor-history");
    const otherHistory = other.locator("#keepDataPeriodDays");
    await expect(otherHistory).toHaveValue("42");
    await otherHistory.fill("90");
    await other.getByRole("button", { name: "Save" }).click();
    await expect(other.getByText("Saved.")).toBeVisible();

    await page.getByRole("link", { name: "General" }).click();
    await page.getByPlaceholder("https://", { exact: true }).fill("https://monitor.test");
    await save.click();
    await expect.poll(() => settings.saved.length).toBe(3);
    expect(settings.saved[2]).toEqual({ primaryBaseURL: "https://monitor.test" });
    await other.reload();
    await expect(otherHistory).toHaveValue("90");
});

test("a saved value is not sent again before the settings are loaded", async ({ page, context }) => {
    const settings = await interceptSettings(page);
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/monitor-history");
    const history = page.locator("#keepDataPeriodDays");
    const save = page.getByRole("button", { name: "Save" });
    await expect(history).toHaveValue("365");

    settings.hold("getSettings");
    await history.fill("42");
    await save.click();
    await expect.poll(() => settings.held.length).toBe(1);

    const other = await context.newPage();
    await other.goto("./settings/monitor-history");
    const otherHistory = other.locator("#keepDataPeriodDays");
    await expect(otherHistory).toHaveValue("42");
    await otherHistory.fill("90");
    await other.getByRole("button", { name: "Save" }).click();
    await expect(other.getByText("Saved.")).toBeVisible();

    await page.getByRole("link", { name: "General" }).click();
    await page.getByPlaceholder("https://", { exact: true }).fill("https://monitor.test");
    await save.click();
    await expect.poll(() => settings.held.length).toBe(2);
    expect(settings.saved).toEqual([{ keepDataPeriodDays: 42 }, { primaryBaseURL: "https://monitor.test" }]);

    settings.release();
    await page.getByRole("link", { name: "Monitor History" }).click();
    await expect(history).toHaveValue("90");
});

test("an entry that is saved while the connection is lost stays in the form", async ({ page }) => {
    const settings = await interceptSettings(page);
    await page.goto("./dashboard");
    await login(page);
    await page.goto("./settings/monitor-history");
    const history = page.locator("#keepDataPeriodDays");
    const save = page.getByRole("button", { name: "Save" });
    await expect(history).toHaveValue("365");

    const logins = settings.answers("loginByToken");
    await settings.lose();
    await history.fill("42");
    // The page sends this once it is connected again, before it has logged in.
    await save.click();
    await expect.poll(() => settings.answers("loginByToken"), { timeout: 15_000 }).toBeGreaterThan(logins);
    await expect.poll(() => settings.answers("setSettings")).toBe(1);
    await expect(history).toHaveValue("42");

    await save.click();
    await expect.poll(() => settings.answers("setSettings")).toBe(2);
    await page.reload();
    await expect(history).toHaveValue("42");
});
