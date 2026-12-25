import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { login, openFromDetails, restoreSqliteSnapshot } from "../util-test";

/** The names of the fields that the monitor form sends. The server decides by name what it stores. */

/** What `getMonitor` returns and the server does not store with an edit. */
const readOnly = new Set([
    "active",
    "childrenIDs",
    "dns_last_result",
    "forceInactive",
    "id",
    "includeSensitiveData",
    "maintenance",
    "path",
    "pathName",
    "tags",
    "weight",
]);

interface Monitor {
    type?: string;
}

interface Frame {
    type: string;
    event?: string;
    args?: Array<Monitor & { monitor?: Monitor }>;
}

/** Collects the monitors that the page sends to be saved and those that it loads. */
function recordMonitors(page: Page) {
    const sent: Array<{ event: string; names: Array<string> }> = [];
    const loaded: Array<Array<string>> = [];
    page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => {
            const { event, args = [] }: Frame = JSON.parse(String(payload));
            if (event === "add" || event === "editMonitor") {
                sent.push({ event, names: Object.keys(args[0] ?? {}).sort() });
            }
        });
        socket.on("framereceived", ({ payload }) => {
            const { type, args = [] }: Frame = JSON.parse(String(payload));
            const monitor = type === "reply" ? args[0]?.monitor : undefined;
            if (monitor) {
                loaded.push(Object.keys(monitor));
            }
        });
    });
    return { sent, loaded };
}

test("the form for a new, an edited and a cloned monitor sends these fields", async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { sent, loaded } = recordMonitors(page);
    await page.goto("./add");
    await login(page);

    const typeSelect = page.getByTestId("monitor-type-select");
    /** Shows the form of every type, so that each can add its own fields, and saves a manual monitor. */
    async function save(count: number) {
        const types = await typeSelect
            .locator("option")
            .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""));
        expect(types.length).toBeGreaterThan(20);
        for (const type of [...types, "manual"]) {
            await typeSelect.selectOption(type);
        }
        await page.getByTestId("save-button").click();
        await expect.poll(() => sent.length).toBe(count);
        return sent[count - 1];
    }

    await page.getByTestId("friendly-name-input").fill("Sent");
    const added = await save(1);
    await page.waitForURL(/\/dashboard\/\d+/);

    await openFromDetails(page, "Edit");
    await expect(page.getByTestId("friendly-name-input")).toHaveValue("Sent");
    const edited = await save(2);

    await page.locator("a.item", { hasText: "Sent" }).click();
    await openFromDetails(page, "Clone");
    await expect(page.getByTestId("friendly-name-input")).toHaveValue(/Sent/);
    const cloned = await save(3);
    await page.waitForURL(/\/dashboard\/\d+/);

    const known = new Set(loaded[0]);
    expect(known.size).toBeGreaterThan(80);
    const describeNames = ({ event, names }: (typeof sent)[number]) => ({
        event,
        readOnly: names.filter((name) => readOnly.has(name)),
        // Fields of the form alone, and stored fields that `getMonitor` leaves out while they are empty. A new field of
        // the form shows up here.
        notLoaded: names.filter((name) => !known.has(name)),
    });
    expect([added, edited, cloned].map(describeNames)).toEqual([
        {
            event: "add",
            readOnly: [],
            notLoaded: ["authMethod", "httpBodyEncoding", "humanReadableInterval", "ipFamily"],
        },
        {
            event: "editMonitor",
            readOnly: [...readOnly],
            notLoaded: ["httpBodyEncoding", "humanReadableInterval"],
        },
        {
            event: "add",
            readOnly: ["active", "dns_last_result", "weight"],
            notLoaded: ["httpBodyEncoding", "humanReadableInterval"],
        },
    ]);
});
