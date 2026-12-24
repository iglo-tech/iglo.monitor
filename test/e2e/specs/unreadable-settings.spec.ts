import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { createManualMonitor, login, restoreSqliteSnapshot, selectAffectedMonitor } from "../util-test";

interface Item {
    strategy?: string;
    type?: string;
    kafkaProducerBrokers?: null;
    conditions?: null;
    unreadableSettings?: Array<string>;
    timeRange?: Array<{ hours: number; minutes: number } | null>;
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

    test("a Kafka monitor asks for a broker after its unreadable brokers are replaced", async ({ page }) => {
        const names = ["accepted_statuscodes", "conditions", "kafkaProducerBrokers"];
        const kafka = { type: "kafka-producer", kafkaProducerTopic: "topic", kafkaProducerMessage: "message" };
        const sent = await changeServerFrames(page, (payload, event) => {
            if (event === "getMonitor" && payload.monitor) {
                const settings = Object.fromEntries(names.map((name) => [name, null]));
                Object.assign(payload.monitor, kafka, settings, { unreadableSettings: names });
            }
        });
        await createManualMonitor(page, "damaged");
        const id = new URL(page.url()).pathname.split("/").pop();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`./edit/${id}`);
        const buttons = page.getByRole("button", { name: "Use the default" });
        await expect(buttons).toHaveCount(3);
        const boxes = await buttons.evaluateAll((elements) =>
            elements.map((element) => {
                const { top, bottom } = element.getBoundingClientRect();
                return { top, bottom };
            })
        );
        const rows = boxes.filter(({ top }, index) => index === 0 || top !== boxes[index - 1].top);
        expect(rows.length).toBeGreaterThan(1);
        for (const [index, { top }] of rows.slice(1).entries()) {
            expect(top - rows[index].bottom).toBeGreaterThanOrEqual(4);
        }

        for (const _ of names) {
            await buttons.first().click();
        }
        await expect(buttons).toHaveCount(0);
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Please set the brokers for this monitor.")).toBeVisible();
        expect(sent("editMonitor")).toEqual([]);
    });

    test("an unreadable strategy and unreadable times are shown until they are set", async ({ page }) => {
        const sent = await changeServerFrames(page, (payload, event) => {
            if (event === "getMaintenance" && payload.maintenance) {
                payload.maintenance.strategy = "someday";
                payload.maintenance.timeRange = [{ hours: 10, minutes: 0 }, null];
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

        const alert = page.locator("form .alert-danger");
        const toasts = page.locator(".Vue-Toastification__toast");
        const save = page.getByRole("button", { name: "Save" });
        const strategy = "The stored strategy cannot be read: someday.";
        await expect(alert).toContainText(strategy);
        await save.click();
        await expect(toasts.filter({ hasText: strategy })).toBeVisible();

        await page.locator("#strategy").selectOption("recurring-interval");
        const times = "The stored times of the maintenance window cannot be read.";
        await expect(alert).toContainText(times);
        const picker = page.getByLabel("Datepicker input").locator("input").first();
        await expect(picker).toHaveValue("");
        await save.click();
        await expect(toasts.filter({ hasText: times })).toBeVisible();
        expect(sent("editMaintenance")).toEqual([]);

        await picker.click();
        await page.getByRole("dialog", { name: "Datepicker menu" }).getByText("Select", { exact: true }).click();
        await expect(alert).toHaveCount(0);
        await expect(picker).not.toHaveValue("");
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
