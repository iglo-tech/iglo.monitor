import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, restoreSqliteSnapshot } from "../util-test";

const examples = {
    csharp: "new WebClient()",
    go: "http.Get(PushURL)",
    java: "HttpURLConnection",
    "javascript-fetch": "const pushURL =",
    php: "curl_init()",
    python: "urllib.request",
    "typescript-fetch": "const pushURL: string",
    "bash-curl": "curl -s",
    powershell: "Invoke-WebRequest",
};

async function addPushMonitor(page: Page) {
    await page.goto("./add");
    await login(page);
    await page.getByTestId("monitor-type-select").selectOption("push");
    await page.getByTestId("friendly-name-input").fill("Nightly backup");
    await page.locator("#interval").fill("90");
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

test.beforeEach(async () => {
    expect((await restoreSqliteSnapshot()).ok).toBe(true);
});

test("a push monitor shows every example with its own URL and interval", async ({ page }) => {
    const errors: Array<string> = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await addPushMonitor(page);

    const url = await page.getByRole("link", { name: /\/api\/push\// }).textContent();
    const select = page.locator("#push-current-example");
    if (!(await select.isVisible())) {
        await page.getByText("How to use Push monitor?").click();
    }
    const code = page.locator(".prism-editor__textarea");
    await expect(code).toHaveValue(/const pushURL =/);
    await expect(select.locator("option")).toHaveCount(Object.keys(examples).length);
    for (const [example, text] of Object.entries(examples)) {
        await select.selectOption(example);
        await expect(code).toHaveValue(new RegExp(RegExp.escape(text)));
        const value = await code.inputValue();
        expect(value).toContain(url);
        expect(value).toMatch(/interval\b.*= ?90\b/i);
        expect(value).not.toContain("example.com");
    }
    expect(errors).toEqual([]);
});

test("an example that cannot be loaded shows the reason", async ({ page }) => {
    const errors: Array<string> = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.routeWebSocket(/\/ws$/, (browser) => {
        const server = browser.connectToServer();
        browser.onMessage((message) => {
            server.send(String(message).replace('"javascript-fetch"', '"missing"'));
        });
    });
    await addPushMonitor(page);

    await expect(page.getByText("Unknown push example.")).toBeVisible();
    expect(errors).toEqual([]);
});
