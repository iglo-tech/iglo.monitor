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
