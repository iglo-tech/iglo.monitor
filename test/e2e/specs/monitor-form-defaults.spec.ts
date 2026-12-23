import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

const broker = "broker.example.test:9092";
const node = "http://127.0.0.1:9";

async function addInApp(page: Page, type: string) {
    await page.getByRole("link", { name: "Dashboard" }).first().click();
    await page.getByRole("link", { name: "Add New Monitor" }).click();
    await page.getByTestId("monitor-type-select").selectOption(type);
}

function multiselect(page: Page, id: string) {
    return page.locator(".multiselect", { has: page.locator(`#${id}`) });
}

async function addTag(page: Page, id: string, value: string) {
    await multiselect(page, id).click();
    await page.locator(`#${id}`).fill(value);
    await page.locator(`#${id}`).press("Enter");
    await page.locator(`#${id}`).press("Escape");
}

function tags(page: Page, id: string) {
    return multiselect(page, id).locator(".multiselect__tag");
}

test.describe("Add form defaults", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./add");
        await expect(page.getByPlaceholder("Username").or(page.getByTestId("monitor-type-select"))).toBeVisible();
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
            await page.goto("./add");
        }
    });

    test("does not carry Kafka values over to the next form", async ({ page }) => {
        const mechanism = multiselect(page, "kafkaProducerSaslMechanism");

        await addInApp(page, "kafka-producer");
        await addTag(page, "kafkaProducerBrokers", broker);
        await mechanism.click();
        await page.getByRole("option", { name: "plain", exact: true }).click();
        await page.locator("#kafkaProducerSaslUsername").fill("kafka-user");
        await page.locator("#kafkaProducerSaslPassword input").fill("kafka-password");
        await expect(tags(page, "kafkaProducerBrokers")).toHaveText([broker]);

        await addInApp(page, "kafka-producer");
        await expect(tags(page, "kafkaProducerBrokers")).toHaveCount(0);
        await expect(mechanism).toContainText("None");
        await expect(page.locator("#kafkaProducerSaslUsername")).toBeHidden();

        await mechanism.click();
        await page.getByRole("option", { name: "plain", exact: true }).click();
        await expect(page.locator("#kafkaProducerSaslUsername")).toHaveValue("");
        await expect(page.locator("#kafkaProducerSaslPassword input")).toHaveValue("");
    });

    test("does not carry RabbitMQ values over, and Edit and Clone keep the saved ones", async ({ page }) => {
        await addInApp(page, "rabbitmq");
        await addTag(page, "rabbitmqNodes", node);
        await page.locator("#rabbitmqUsername").fill("rabbit-user");
        await page.locator("#rabbitmqPassword input").fill("rabbit-password");
        await expect(tags(page, "rabbitmqNodes")).toHaveText([node]);

        await addInApp(page, "rabbitmq");
        await expect(tags(page, "rabbitmqNodes")).toHaveCount(0);
        await expect(page.locator("#rabbitmqUsername")).toHaveValue("");
        await expect(page.locator("#rabbitmqPassword input")).toHaveValue("");

        await addTag(page, "rabbitmqNodes", node);
        await page.locator("#rabbitmqUsername").fill("rabbit-user");
        await page.locator("#rabbitmqPassword input").fill("rabbit-password");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(tags(page, "rabbitmqNodes")).toHaveText([node]);
        await expect(page.locator("#rabbitmqUsername")).toHaveValue("rabbit-user");

        await page.goBack();
        await page.getByRole("link", { name: "Clone" }).click();
        await expect(tags(page, "rabbitmqNodes")).toHaveText([node]);
        await expect(page.locator("#rabbitmqUsername")).toHaveValue("rabbit-user");

        await addInApp(page, "rabbitmq");
        await expect(tags(page, "rabbitmqNodes")).toHaveCount(0);
    });
});
