// @ts-nocheck
import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot, screenshot } from "../util-test";

test.describe("Domain Expiry Notification", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot(page);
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
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot(page);
    });

    // vue-i18n deletes this.$t when a component unmounts. A checkDomain reply that
    // arrives after the monitor form is gone must not call it (or anything else).
    test("ignores a checkDomain reply that arrives after the form unmounts", async ({ page }) => {
        const pageErrors = [];
        page.on("pageerror", (error) => pageErrors.push(error.message));

        let releaseHeld;
        let heldArrived;
        const held = new Promise((resolve) => {
            heldArrived = resolve;
        });
        let replyDelivered;
        const delivered = new Promise((resolve) => {
            replyDelivered = resolve;
        });
        let heldID = null;

        await page.routeWebSocket(/\/ws$/, (ws) => {
            const server = ws.connectToServer();
            ws.onMessage((message) => {
                const parsed = JSON.parse(message);
                if (parsed.event === "checkDomain" && heldID === null) {
                    heldID = parsed.id;
                    releaseHeld = () => server.send(message);
                    heldArrived();
                    return;
                }
                server.send(message);
            });
            server.onMessage((message) => {
                ws.send(message);
                if (heldID !== null && JSON.parse(message).id === heldID) {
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
        await held;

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
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot(page);
    });

    // Saving in Edit mode re-runs init() while the form stays mounted. A checkDomain
    // reply still in flight is for the URL that was just saved, so it must still apply.
    test("applies a checkDomain reply that arrives after an edit save", async ({ page }) => {
        let holdCheckDomain = false;
        let heldMessage = null;
        let heldArrived;
        let held = null;
        let afterSaveGetMonitor;
        const getMonitorReplied = new Promise((resolve) => {
            afterSaveGetMonitor = resolve;
        });
        let watchGetMonitorID = null;
        let saveSent = false;
        let server;

        await page.routeWebSocket(/\/ws$/, (ws) => {
            server = ws.connectToServer();
            ws.onMessage((message) => {
                const parsed = JSON.parse(message);
                if (holdCheckDomain && parsed.event === "checkDomain" && heldMessage === null) {
                    heldMessage = message;
                    heldArrived();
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
                if (watchGetMonitorID !== null && JSON.parse(message).id === watchGetMonitorID) {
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

        held = new Promise((resolve) => {
            heldArrived = resolve;
        });
        holdCheckDomain = true;
        await page.getByTestId("url-input").fill("http://localhost:9");
        await held;

        await page.getByTestId("save-button").click();
        await getMonitorReplied;

        server.send(heldMessage);
        await expect(page.getByText('The domain "localhost" is not a candidate')).toBeVisible();
    });
});
