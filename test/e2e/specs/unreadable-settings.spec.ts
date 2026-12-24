import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createManualMonitor, login, restoreSqliteSnapshot, selectAffectedMonitor } from "../util-test";

interface Item {
    conditions?: null;
    unreadableSettings?: Array<string>;
    timeRange?: Array<null>;
    dateRange?: Array<string | null>;
}

interface Payload {
    monitor?: Item;
    maintenance?: Item;
    [id: number]: Item;
}

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args?: Array<Payload>;
}

interface Sent {
    event: string;
    args: Array<unknown>;
}

/** Shows the page what the server sends for an unreadable row, and collects what the page saves. */
async function changeServerFrames(page: Page, change: (payload: Payload, event: string) => void) {
    const sent: Array<Sent> = [];
    await page.routeWebSocket(/./, (socket) => {
        const server = socket.connectToServer();
        const requests = new Map<string, string>();
        socket.onMessage((data) => {
            const { id, event, args = [] }: Frame = JSON.parse(String(data));
            if (event) {
                requests.set(id ?? "", event);
                sent.push({ event, args });
            }
            server.send(data);
        });
        server.onMessage((data) => {
            const frame: Frame = JSON.parse(String(data));
            const [payload] = frame.args ?? [];
            if (payload) {
                change(payload, (frame.type === "reply" ? requests.get(frame.id ?? "") : frame.event) ?? "");
            }
            socket.send(JSON.stringify(frame));
        });
    });
    return (event: string) => sent.filter((request) => request.event === event);
}

const unreadable = { conditions: null, unreadableSettings: ["conditions"] };
const message = "Some stored settings of this monitor cannot be read: Conditions";

test.describe("Unreadable settings", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./dashboard");
        await login(page);
    });

    test("a monitor names them and is saved only after they are replaced", async ({ page }) => {
        let broken = true;
        const sent = await changeServerFrames(page, (payload, event) => {
            if (broken && event === "getMonitor" && payload.monitor) {
                Object.assign(payload.monitor, unreadable);
            }
            if (broken && ["monitorList", "updateMonitorIntoList"].includes(event)) {
                for (const monitor of Object.values(payload)) {
                    Object.assign(monitor, unreadable);
                }
            }
        });
        await createManualMonitor(page, "damaged");
        const details = page.getByRole("alert").filter({ hasText: message });
        await expect(details).toBeVisible();

        const id = new URL(page.url()).pathname.split("/").pop();
        await page.goto(`./edit/${id}`);
        const alert = page.locator("form .alert-danger").filter({ hasText: message });
        await expect(alert).toBeVisible();
        await page.getByTestId("save-button").click();
        await expect(page.locator(".Vue-Toastification__toast").filter({ hasText: message })).toBeVisible();
        expect(sent("editMonitor")).toEqual([]);

        await alert.getByRole("button", { name: "Use the default: Conditions" }).click();
        await expect(alert).toBeHidden();
        broken = false;
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.")).toBeVisible();
        expect(sent("editMonitor")).toHaveLength(1);
        const [{ args }] = sent("editMonitor");
        expect(args[0]).toMatchObject({ name: "damaged", conditions: [] });
        expect(args[0]).not.toHaveProperty("unreadableSettings");
        await page.goto(`./dashboard/${id}`);
        await expect(page.getByRole("heading", { name: "damaged" })).toBeVisible();
        await expect(details).toHaveCount(0);
    });

    test("a maintenance without readable times opens with empty times", async ({ page }) => {
        await changeServerFrames(page, (payload, event) => {
            if (event === "getMaintenance" && payload.maintenance) {
                payload.maintenance.timeRange = [null, null];
            }
        });
        await createManualMonitor(page, "affected");
        await page.goto("./add-maintenance");
        await selectAffectedMonitor(page, "affected");
        await page.locator("#name").fill("damaged");
        await page.locator("#strategy").selectOption("recurring-interval");
        await page.getByRole("button", { name: "Save" }).click();
        await page.waitForURL("**/maintenance");
        await page.getByRole("link", { name: "Edit this maintenance schedule" }).click();
        await expect(page.locator("#name")).toHaveValue("damaged");
        await expect(page.getByLabel("Datepicker input").locator("input").first()).toHaveValue("");

        await page.getByRole("button", { name: "Save" }).click();
        await expect(page.getByText("Invalid maintenance time")).toBeVisible();
    });

    for (const choice of ["removed", "replaced"]) {
        test(`an unreadable end date is shown until it is ${choice}`, async ({ page }) => {
            const sent = await changeServerFrames(page, (payload, event) => {
                if (event === "getMaintenance" && payload.maintenance) {
                    payload.maintenance.dateRange = [null, "31.01.2027"];
                }
            });
            await createManualMonitor(page, "affected");
            await page.goto("./add-maintenance");
            await selectAffectedMonitor(page, "affected");
            await page.locator("#name").fill("damaged");
            await page.locator("#strategy").selectOption("recurring-interval");
            await page.getByRole("button", { name: "Save" }).click();
            await page.waitForURL("**/maintenance");
            await page.getByRole("link", { name: "Edit this maintenance schedule" }).click();

            const text = "The stored date cannot be read: End Date/Time, 31.01.2027";
            const alert = page.locator("form .alert-danger").filter({ hasText: text });
            await expect(alert).toBeVisible();
            await page.getByRole("button", { name: "Save" }).click();
            await expect(page.locator(".Vue-Toastification__toast").filter({ hasText: text })).toBeVisible();
            expect(sent("editMaintenance")).toEqual([]);

            const date = choice === "removed" ? null : "2099-01-01T10:00";
            if (date === null) {
                await alert.getByRole("button", { name: "Remove: End Date/Time" }).click();
            } else {
                await page.locator("input[type='datetime-local']").last().fill(date);
            }
            await expect(alert).toBeHidden();
            await page.getByRole("button", { name: "Save" }).click();
            await page.waitForURL("**/maintenance");
            const [{ args }] = sent("editMaintenance");
            expect(args[0]).toMatchObject({ title: "damaged", dateRange: [null, date] });
        });
    }
});
