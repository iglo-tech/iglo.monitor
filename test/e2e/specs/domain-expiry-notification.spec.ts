import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot, screenshot } from "../util-test";

test.describe("Domain Expiry Notification", () => {
    test.beforeEach(async () => {
        await restoreSqliteSnapshot();
    });

    test("TLD enabled for new monitor", async ({ page }, testInfo) => {
        await page.goto("./add");
        await login(page);

        const monitorTypeSelect = page.getByTestId("monitor-type-select");
        await monitorTypeSelect.selectOption("http");

        await page.getByTestId("url-input").fill("https://example.com");

        const checkbox = page.getByLabel("Domain Name Expiry Notification");
        await expect(checkbox).toBeChecked();

        await screenshot(testInfo, page);
    });
});

test.describe("Domain expiry check after leaving the page", () => {
    test.beforeEach(async () => {
        await restoreSqliteSnapshot();
    });

    // vue-i18n deletes this.$t when a component unmounts. A checkDomain reply that
    // arrives after the monitor form is gone must not call it (or anything else).
    test("ignores a checkDomain reply that arrives after the form unmounts", async ({ page }) => {
        const pageErrors: Array<string> = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));

        const { promise: held, resolve: hold } = Promise.withResolvers<() => void>();
        const { promise: delivered, resolve: replyDelivered } = Promise.withResolvers<void>();
        let heldID: number | null = null;

        await page.routeWebSocket(/\/ws$/, (ws) => {
            const server = ws.connectToServer();
            ws.onMessage((message) => {
                const parsed = JSON.parse(String(message));
                if (parsed.event === "checkDomain" && heldID === null) {
                    heldID = parsed.id;
                    hold(() => server.send(message));
                    return;
                }
                server.send(message);
            });
            server.onMessage((message) => {
                ws.send(message);
                if (heldID !== null && JSON.parse(String(message)).id === heldID) {
                    replyDelivered();
                }
            });
        });

        await page.goto("./add");
        await login(page);
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("friendly-name-input").fill("Late checkDomain reply");
        // An IP address has no domain, so the server answers with a translatable error.
        await page.getByTestId("url-input").fill("http://127.0.0.1:9");
        const releaseHeld = await held;

        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");

        releaseHeld();
        await delivered;
        // The reply is dispatched synchronously in the page, so this evaluate runs after its handler.
        await page.evaluate(() => undefined);

        expect(pageErrors).toEqual([]);
    });
});

test.describe("Domain expiry check during an edit save", () => {
    test.beforeEach(async () => {
        await restoreSqliteSnapshot();
    });

    // Saving in Edit mode re-runs init() while the form stays mounted. A checkDomain
    // reply still in flight is for the URL that was just saved, so it must still apply.
    test("applies a checkDomain reply that arrives after an edit save", async ({ page }) => {
        let holdCheckDomain = false;
        const { promise: held, resolve: hold } = Promise.withResolvers<() => void>();
        const { promise: getMonitorReplied, resolve: afterSaveGetMonitor } = Promise.withResolvers<void>();
        let watchGetMonitorID: number | null = null;
        let saveSent = false;

        await page.routeWebSocket(/\/ws$/, (ws) => {
            const server = ws.connectToServer();
            ws.onMessage((message) => {
                const parsed = JSON.parse(String(message));
                if (holdCheckDomain && parsed.event === "checkDomain") {
                    holdCheckDomain = false;
                    hold(() => server.send(message));
                    return;
                }
                if (parsed.event === "editMonitor") {
                    saveSent = true;
                }
                if (saveSent && parsed.event === "getMonitor") {
                    watchGetMonitorID = parsed.id;
                }
                server.send(message);
            });
            server.onMessage((message) => {
                ws.send(message);
                if (watchGetMonitorID !== null && JSON.parse(String(message)).id === watchGetMonitorID) {
                    afterSaveGetMonitor();
                }
            });
        });

        await page.goto("./add");
        await login(page);
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("friendly-name-input").fill("Edit save checkDomain");
        await page.getByTestId("url-input").fill("http://127.0.0.1:9");
        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");
        const monitorID = page.url().split("/").pop();

        await page.goto(`./edit/${monitorID}`);
        // Neither host is an ICANN domain, and both refuse connections at once. The reason
        // names the host, so each URL has its own text.
        await expect(page.getByText('The domain "127.0.0.1" is not a candidate')).toBeVisible();

        holdCheckDomain = true;
        await page.getByTestId("url-input").fill("http://localhost:9");
        const releaseHeld = await held;

        await page.getByTestId("save-button").click();
        await getMonitorReplied;

        releaseHeld();
        await expect(page.getByText('The domain "localhost" is not a candidate')).toBeVisible();
    });
});
