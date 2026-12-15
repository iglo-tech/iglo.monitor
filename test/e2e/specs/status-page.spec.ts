// @ts-nocheck
import { expect, test } from "@playwright/test";
import { login, restoreSqliteSnapshot, screenshot, serverUrl } from "../util-test";

async function saveStatusPage(page) {
    // A successful save reloads the page (or opens /status/<slug>). Wait for the new
    // document's DOMContentLoaded: "framenavigated" also fires on the old document,
    // because vue-router's beforeunload handler calls history.replaceState just before
    // the reload, and waitForLoadState then returns at once for the old document.
    // Armed before the click, while the editor page is fully loaded and nothing else
    // navigates, so the only main-frame DOMContentLoaded it can see is the save's.
    // Awaiting both together reports a failed save once, without a dangling wait.
    await Promise.all([
        page.waitForEvent("domcontentloaded"),
        (async () => {
            await page.getByTestId("save-button").click();
            await expect(page.getByTestId("edit-sidebar")).toHaveCount(0);
        })(),
    ]);
}

async function openStatusPageEditor(page) {
    await page.getByTestId("edit-button").click();
    await waitForStatusPageEditor(page);
}

async function waitForStatusPageEditor(page) {
    await expect(page.getByTestId("edit-sidebar")).toHaveCount(1);
    await expect(page.getByTestId("edit-sidebar")).toHaveAttribute("data-editable-config-ready", "true");
    await expect(page.getByTestId("save-button")).toBeEnabled();
}

async function waitForHeadContent(page, expected) {
    await page.waitForFunction((text) => document.head.innerHTML.includes(text), expected, { timeout: 10000 });
}

async function fetchRSS(page, url) {
    const response = await page.request.get(url);
    return {
        status: response.status(),
        contentType: response.headers()["content-type"],
        body: await response.text(),
    };
}

async function waitForRSSContent(page, url, expected) {
    let latest;
    await expect
        .poll(
            async () => {
                latest = await fetchRSS(page, url);
                return latest.status === 200 ? latest.body : `status ${latest.status}`;
            },
            { timeout: 10000 }
        )
        .toContain(expected);

    expect(latest.status).toBe(200);
    expect(latest.contentType).toBe("application/rss+xml; charset=utf-8");
    return latest.body;
}

test.describe("Status Page", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot(page);
    });

    test("create and edit", async ({ page }, testInfo) => {
        test.setTimeout(60000); // Keep the timeout increase for stability

        // Monitor
        const monitorName = "Monitor for Status Page";
        const tagName = "monitor_name";
        const tagValue = "Acme Inc";
        const tagName2 = "monitor_type";
        const tagValue2 = "Phoenix"; // Add second tag value
        const monitorUrl = `${serverUrl}/status`;
        const monitorCustomUrl = `${serverUrl}/dashboard`;

        // Status Page
        const footerText = "This is footer text.";
        const refreshInterval = 30;
        const theme = "dark";
        const googleAnalyticsId = "G-123";
        const umamiAnalyticsScriptUrl = `${serverUrl}/umami-script.js`;
        const umamiAnalyticsWebsiteId = "606487e2-bc25-45f9-9132-fa8b065aad46";
        const plausibleAnalyticsScriptUrl = `${serverUrl}/plausible-script.js`;
        const plausibleAnalyticsDomainsUrls = "one.com,two.com";
        const matomoUrl = serverUrl;
        const matomoSiteId = "123456789";
        const customCss = "body { background: rgb(0, 128, 128) !important; }";
        const descriptionText = "This is an example status page.";
        const incidentTitle = "Example Outage Incident";
        const incidentContent = "Sample incident message.";
        const groupName = "Example Group 1";

        // Set up a monitor that can be added to the Status Page
        await page.goto("./add");
        await login(page);
        await page.route("https://www.googletagmanager.com/**", (route) => route.fulfill({ body: "" }));
        await expect(page.getByTestId("monitor-type-select")).toBeVisible();
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("friendly-name-input").fill(monitorName);
        await page.getByTestId("url-input").fill(monitorUrl);

        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*"); // wait for the monitor to be created

        // Attach both tags through the supported monitor editor flow after the monitor has an ID.
        const monitorId = Number(new URL(page.url()).pathname.split("/").at(-1));
        await page.goto(`./edit/${monitorId}`);
        await page.getByTestId("add-tag-button").click();
        // Bootstrap focuses the dialog once its fade-in transition ends. A color dropdown
        // opened before that loses focus and closes, so wait for that focus first.
        await expect(page.getByRole("dialog")).toBeFocused();
        await page.getByTestId("tag-name-input").fill(tagName);
        await page.getByTestId("tag-value-input").fill(tagValue);
        await page.getByTestId("tag-color-select").click();
        await page.getByTestId("tag-color-select").getByRole("option", { name: "Orange" }).click();
        await page.getByRole("button", { name: "Add Another Tag" }).click();
        await page.getByTestId("tag-name-input").fill(tagName2);
        await page.getByTestId("tag-value-input").fill(tagValue2);
        await page.getByTestId("tag-color-select").click();
        await page.getByTestId("tag-color-select").getByRole("option", { name: "Blue" }).click();
        await page.getByTestId("add-tags-final-button").click();
        const tagsManager = page.getByRole("heading", { name: "Tags" }).locator("..");
        await expect(
            tagsManager.locator(".mb-2.p-1 .tag-text").filter({ hasText: `${tagName}: ${tagValue}` })
        ).toBeVisible();
        await expect(
            tagsManager.locator(".mb-2.p-1 .tag-text").filter({ hasText: `${tagName2}: ${tagValue2}` })
        ).toBeVisible();
        await page.getByTestId("save-button").click();
        // The toast appears once the server has saved the monitor (after the tags); the
        // button's brief disabled state can be over before the first check.
        await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
        await page.goto(`./dashboard/${monitorId}`);

        // Create a new status page
        await page.goto("./add-status-page");
        await screenshot(testInfo, page);

        await page.getByTestId("name-input").fill("Example");
        await page.getByTestId("slug-input").fill("example");
        await page.getByTestId("submit-button").click();
        await page.waitForURL("/status/example?edit"); // wait for the page to be created
        await waitForStatusPageEditor(page);

        // Fill in some details
        await page.getByTestId("description-input").fill(descriptionText);
        await page.getByTestId("footer-text-input").fill(footerText);
        await page.getByTestId("refresh-interval-input").fill(String(refreshInterval));
        await page.getByTestId("theme-select").selectOption(theme);
        await page.getByTestId("show-tags-checkbox").uncheck();
        await page.getByTestId("show-powered-by-checkbox").uncheck();
        await page.getByTestId("show-certificate-expiry-checkbox").uncheck();
        await page.getByTestId("analytics-type-select").selectOption("google");
        await page.getByTestId("analytics-id-input").fill(googleAnalyticsId);
        await page.getByTestId("custom-css-input").getByTestId("textarea").fill(customCss); // Prism

        // Add an incident
        await page.getByTestId("create-incident-button").click();
        await page.getByTestId("incident-title").isEditable();
        await page.getByTestId("incident-title").fill(incidentTitle);
        await page.getByTestId("incident-content-editable").fill(incidentContent);
        await page.getByTestId("post-incident-button").click();

        // Add a group
        await page.getByTestId("add-group-button").click();
        const newGroupName = page.getByTestId("group-name");
        await expect(newGroupName).toBeVisible();
        await expect(newGroupName).toBeEditable();
        await expect(newGroupName).toHaveText("Services");
        await newGroupName.fill(groupName);

        // Add the monitor
        await page.getByTestId("monitor-select").click(); // Vue-Multiselect component
        await page.getByTestId("monitor-select").getByRole("option", { name: monitorName }).click();
        await expect(page.getByTestId("monitor")).toHaveCount(1);
        await expect(page.getByTestId("monitor-name")).toContainText(monitorName);
        await expect(page.getByTestId("monitor-name")).not.toHaveAttribute("href");

        // Set public url on
        await page.getByTestId("monitor-settings").click();
        await page.getByTestId("show-clickable-link").check();
        await page.getByTestId("custom-url-input").fill(monitorCustomUrl);
        await page.getByTestId("monitor-settings-close").click();

        // Save the changes
        await screenshot(testInfo, page);
        await saveStatusPage(page);

        // Ensure changes are visible
        await expect(page.getByTestId("incident")).toHaveCount(1);
        await expect(page.getByTestId("incident-title")).toContainText(incidentTitle);
        await expect(page.getByTestId("incident-content")).toContainText(incidentContent);
        await expect(page.getByTestId("group-name")).toContainText(groupName);
        await expect(page.getByTestId("powered-by")).toHaveCount(0);

        await expect(page.getByTestId("monitor-name")).toHaveAttribute("href", monitorCustomUrl);

        await expect(page.getByTestId("update-countdown-text")).toContainText("00:");
        const updateCountdown = Number(
            (await page.getByTestId("update-countdown-text").textContent()).match(/(\d+):(\d+)/)[2]
        );
        expect(updateCountdown).toBeGreaterThanOrEqual(refreshInterval - 10); // cant be certain when the timer will start, so ensure it's within expected range
        expect(updateCountdown).toBeLessThanOrEqual(refreshInterval);

        await expect(page.locator("body")).toHaveClass(theme);

        // Add Google Analytics ID to head and verify
        await waitForHeadContent(page, "https://www.googletagmanager.com/gtag/js?id=");
        expect(await page.locator("head").innerHTML()).toContain(googleAnalyticsId);

        const backgroundColor = await page.evaluate(() => window.getComputedStyle(document.body).backgroundColor);
        expect(backgroundColor).toEqual("rgb(0, 128, 128)");

        await screenshot(testInfo, page);
        expect(await page.locator("head").innerHTML()).toContain(googleAnalyticsId);

        // Flip the "Show Tags" and "Show Powered By" switches:
        await openStatusPageEditor(page);
        await page.getByTestId("show-tags-checkbox").setChecked(true);
        await page.getByTestId("show-powered-by-checkbox").setChecked(true);

        await screenshot(testInfo, page);

        // Fill in umami analytics after editing
        await page.getByTestId("analytics-type-select").selectOption("umami");
        await page.getByTestId("analytics-script-url-input").fill(umamiAnalyticsScriptUrl);
        await page.getByTestId("analytics-id-input").fill(umamiAnalyticsWebsiteId);
        await saveStatusPage(page);

        // Verify persisted public configuration after a fresh read.
        await page.goto("/status/example");
        await expect(page.getByTestId("powered-by")).toContainText("Powered by");
        const publicConfig = await (await page.request.get("/api/status-page/example")).json();
        expect(publicConfig.config.showTags).toBe(true);
        await expect(page.getByTestId("monitor-tag").filter({ hasText: tagValue })).toBeVisible();
        await expect(page.getByTestId("monitor-tag").filter({ hasText: tagValue2 })).toBeVisible();

        await screenshot(testInfo, page);

        await waitForHeadContent(page, umamiAnalyticsScriptUrl);
        expect(await page.locator("head").innerHTML()).toContain(umamiAnalyticsScriptUrl);
        expect(await page.locator("head").innerHTML()).toContain(umamiAnalyticsWebsiteId);

        await openStatusPageEditor(page);
        // Fill in plausible analytics after editing
        await page.getByTestId("analytics-type-select").selectOption("plausible");
        await page.getByTestId("analytics-script-url-input").fill(plausibleAnalyticsScriptUrl);
        await page.getByTestId("analytics-id-input").fill(plausibleAnalyticsDomainsUrls);
        await saveStatusPage(page);
        await waitForHeadContent(page, plausibleAnalyticsScriptUrl);
        await screenshot(testInfo, page);
        expect(await page.locator("head").innerHTML()).toContain(plausibleAnalyticsScriptUrl);
        expect(await page.locator("head").innerHTML()).toContain(plausibleAnalyticsDomainsUrls);

        await openStatusPageEditor(page);
        // Fill in matomo analytics after editing
        await page.getByTestId("analytics-type-select").selectOption("matomo");
        await page.getByTestId("analytics-script-url-input").fill(matomoUrl);
        await page.getByTestId("analytics-id-input").fill(matomoSiteId);
        await saveStatusPage(page);
        await waitForHeadContent(page, matomoUrl);
        await screenshot(testInfo, page);
        expect(await page.locator("head").innerHTML()).toContain(matomoUrl);
        expect(await page.locator("head").innerHTML()).toContain(matomoSiteId);
    });

    test("loads heartbeat and uptime data after a public reload", async ({ page }, testInfo) => {
        const monitorName = "Public Push Monitor";
        const slug = `public-data-${testInfo.project.name}-${testInfo.workerIndex}-${testInfo.retry}-${testInfo.repeatEachIndex}`;

        await page.goto("./add");
        await login(page);
        await page.getByTestId("monitor-type-select").selectOption("push");
        await page.getByTestId("friendly-name-input").fill(monitorName);

        const pushUrl = await page.locator("#push-url").inputValue();
        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");

        const monitorId = Number(new URL(page.url()).pathname.split("/").at(-1));
        const pushResponse = await page.request.get(`${pushUrl}12`);
        expect(pushResponse.ok()).toBe(true);

        await page.goto("./add-status-page");
        await page.getByTestId("name-input").fill("Public Data");
        await page.getByTestId("slug-input").fill(slug);
        await page.getByTestId("submit-button").click();
        await page.waitForURL(`/status/${slug}?edit`);
        await waitForStatusPageEditor(page);

        await page.getByTestId("add-group-button").click();
        await page.getByTestId("monitor-select").click();
        await page.getByTestId("monitor-select").getByRole("option", { name: monitorName }).click();

        const iconClasses = (await page.getByTestId("monitor-settings").getAttribute("class")).split(/\s+/);
        expect(new Set(iconClasses).size).toBe(iconClasses.length);

        await saveStatusPage(page);
        await page.waitForLoadState("networkidle");

        const heartbeatResponse = page.waitForResponse(
            (response) => response.url().endsWith(`/api/status-page/heartbeat/${slug}`) && response.ok()
        );
        await page.reload();

        const publicData = await (await heartbeatResponse).json();
        expect(publicData.heartbeatList[monitorId]).toHaveLength(1);
        const uptime = publicData.uptimeList[`${monitorId}_24`];
        expect(Number.isFinite(uptime)).toBe(true);
        await expect.soft(page.getByText(`${Math.round(uptime * 10000) / 100}%`, { exact: true })).toBeVisible();
        await expect
            .soft(page.locator(".heartbeat-canvas"))
            .toHaveAttribute("aria-label", "Heartbeat history: 1 checks, 1 up, 0 down");
    });

    // @todo Test certificate expiry
    // @todo Test domain names

    test("RSS feed escapes malicious monitor names", async ({ page }, testInfo) => {
        test.setTimeout(60000);

        // Test various XSS payloads in monitor names
        const maliciousMonitorName1 = "<script>alert(1)</script>";
        const maliciousMonitorName2 = "x</title><script>alert(document.domain)</script><title>";
        const normalMonitorName = "Production API Server";

        await page.goto("./add");
        await login(page);

        // Create first monitor with script tag payload
        await expect(page.getByTestId("monitor-type-select")).toBeVisible();
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("friendly-name-input").fill(maliciousMonitorName1);
        await page.getByTestId("url-input").fill(`${serverUrl}/status/malicious-1`);
        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");
        await expect(page.getByTestId("monitor-status")).toHaveText("down", { ignoreCase: true });

        // Create second monitor with title breakout payload
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("friendly-name-input").fill(maliciousMonitorName2);
        await page.getByTestId("url-input").fill(`${serverUrl}/status/malicious-2`);
        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");
        await expect(page.getByTestId("monitor-status")).toHaveText("down", { ignoreCase: true });

        // Create third monitor with normal name
        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("http");
        await page.getByTestId("friendly-name-input").fill(normalMonitorName);
        await page.getByTestId("url-input").fill(`${serverUrl}/status/normal`);
        await page.getByTestId("save-button").click();
        await page.waitForURL("/dashboard/*");
        await expect(page.getByTestId("monitor-status")).toHaveText("down", { ignoreCase: true });

        // Create a status page
        await page.goto("./add-status-page");
        await page.getByTestId("name-input").fill("Security Test");
        await page.getByTestId("slug-input").fill("security-test");
        await page.getByTestId("submit-button").click();
        await page.waitForURL("/status/security-test?edit");
        await waitForStatusPageEditor(page);

        // Add a group and all monitors
        await page.getByTestId("add-group-button").click();
        await page.getByTestId("group-name").fill("Test Group");

        // Add all three monitors
        await page.getByTestId("monitor-select").click();
        await page.getByTestId("monitor-select").getByRole("option", { name: maliciousMonitorName1 }).click();
        await page.getByTestId("monitor-select").click();
        await page.getByTestId("monitor-select").getByRole("option", { name: maliciousMonitorName2 }).click();
        await page.getByTestId("monitor-select").click();
        await page.getByTestId("monitor-select").getByRole("option", { name: normalMonitorName }).click();

        await saveStatusPage(page);

        // Fetch the RSS feed
        const rssContent = await waitForRSSContent(
            page,
            "/status/security-test/rss",
            "<title>Security Test RSS Feed</title>"
        );

        // Attach RSS content for inspection
        await testInfo.attach("rss-feed.xml", {
            body: rssContent,
            contentType: "application/xml",
        });

        // Verify all payloads are escaped using CDATA
        expect(rssContent).toContain(`<title><![CDATA[${maliciousMonitorName1} is down]]></title>`);
        expect(rssContent).toContain(`<title><![CDATA[${maliciousMonitorName2} is down]]></title>`);
        expect(rssContent).toContain(`<title><![CDATA[${normalMonitorName} is down]]></title>`);

        // Verify RSS feed structure is valid
        expect(rssContent).toContain('<?xml version="1.0"');
        expect(rssContent).toContain("<rss");
        expect(rssContent).toContain("</rss>");

        // Verify RSS feed uses status page title as fallback (from issue #6217)
        expect(rssContent).toContain("<title>Security Test RSS Feed</title>");

        // Verify RSS link uses the correct domain (not localhost hardcoded)
        expect(rssContent).toMatch(/<link>https?:\/\/[^<]+\/status\/security-test<\/link>/);

        // Test custom RSS title functionality
        const customRssTitle = "Custom RSS Feed Title";
        await openStatusPageEditor(page);
        await page.getByTestId("rss-title-input").fill(customRssTitle);
        await saveStatusPage(page);

        // Fetch RSS feed again - should use custom RSS title
        const rssContentCustom = await waitForRSSContent(
            page,
            "/status/security-test/rss",
            `<title>${customRssTitle}</title>`
        );

        // Verify RSS feed uses custom title
        expect(rssContentCustom).toContain(`<title>${customRssTitle}</title>`);

        await testInfo.attach("rss-feed-custom-title.xml", {
            body: rssContentCustom,
            contentType: "application/xml",
        });

        await screenshot(testInfo, page);
    });
});
