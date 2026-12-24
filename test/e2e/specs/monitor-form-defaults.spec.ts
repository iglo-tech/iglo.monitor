import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

const broker = "broker.example.test:9092";
const node = "http://127.0.0.1:9";

async function addInApp(page: Page, type: string) {
    // A click can miss its link while smooth scrolling moves the page, and the old form then stays.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("link", { name: "Dashboard" }).first().click();
    await expect(page).toHaveURL(/\/dashboard$/);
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

function statusCodes(page: Page) {
    return tags(page, "acceptedStatusCodes");
}

async function removeStatusCode(page: Page, code: string) {
    await statusCodes(page).filter({ hasText: code }).locator(".multiselect__tag-icon").click();
}

/**
 * Holds back the requests for a saved monitor until the returned function is called.
 * @param values Values that the answers carry instead of the saved ones
 */
async function holdSavedMonitor(page: Page, values: Record<string, string | number> = {}) {
    const held: Array<() => void> = [];
    const requested = new Set<string>();
    await page.routeWebSocket(/\/ws$/, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (frame.event === "getMonitor") {
                requested.add(frame.id);
                held.push(() => server.send(message));
            } else {
                server.send(message);
            }
        });
        server.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (frame.type === "reply" && requested.has(frame.id)) {
                Object.assign(frame.args[0].monitor, values);
            }
            socket.send(JSON.stringify(frame));
        });
    });
    return async () => {
        await expect.poll(() => held.length).toBeGreaterThan(0);
        for (const send of held.splice(0)) {
            send();
        }
    };
}

/**
 * Save a WebSocket monitor that nothing answers. The WebSocket picker offers no HTTP code, so a monitor with
 * `200-299`, as an earlier version saved it, takes two codes on the HTTP form and one removed after the switch.
 */
async function saveWebsocketMonitor(page: Page, code: "1000" | "200-299") {
    await addInApp(page, code === "1000" ? "websocket-upgrade" : "http");
    if (code === "200-299") {
        await addTag(page, "acceptedStatusCodes", "300-399");
        await page.getByTestId("monitor-type-select").selectOption("websocket-upgrade");
        await removeStatusCode(page, "300-399");
    }
    await page.locator("#url").fill("ws://127.0.0.1:9");
    await expect(statusCodes(page)).toHaveText([code]);
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

const ignoreDockerTls = (page: Page) =>
    page.getByRole("checkbox", { name: "Ignore TLS/SSL error for connection", exact: true });

async function saveDockerHost(page: Page, type: "socket" | "tcp", address: string) {
    const modal = page.locator(".modal.show");
    await modal.locator("#docker-name").fill(address);
    await modal.locator("#docker-type").selectOption(type);
    await modal.locator("#docker-daemon").fill(address);
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
}

/** Adds a Docker host in the form of a monitor and selects it. */
async function addDockerHost(page: Page, type: "socket" | "tcp", address: string) {
    await page.getByRole("button", { name: "open modal to Set Up Docker Host", exact: true }).click();
    await saveDockerHost(page, type, address);
    await page.locator("#docker-host").selectOption({ label: address.trim() });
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

    test("swaps the default status code when the type changes to and from WebSocket", async ({ page }) => {
        const type = page.getByTestId("monitor-type-select");

        await addInApp(page, "http");
        await expect(statusCodes(page)).toHaveText(["200-299"]);
        await type.selectOption("websocket-upgrade");
        await expect(statusCodes(page)).toHaveText(["1000"]);
        await type.selectOption("http");
        await expect(statusCodes(page)).toHaveText(["200-299"]);
        await type.selectOption("websocket-upgrade");
        await type.selectOption("json-query");
        await expect(statusCodes(page)).toHaveText(["200-299"]);

        // The next Add form starts from the defaults again, and its swap still works.
        await type.selectOption("websocket-upgrade");
        await addInApp(page, "http");
        await expect(statusCodes(page)).toHaveText(["200-299"]);
        await type.selectOption("websocket-upgrade");
        await expect(statusCodes(page)).toHaveText(["1000"]);
    });

    test("keeps status codes that the user chose", async ({ page }) => {
        const type = page.getByTestId("monitor-type-select");

        await addInApp(page, "http");
        await addTag(page, "acceptedStatusCodes", "300-399");
        await type.selectOption("websocket-upgrade");
        await expect(statusCodes(page)).toHaveText(["200-299", "300-399"]);

        await removeStatusCode(page, "200-299");
        await type.selectOption("http");
        await expect(statusCodes(page)).toHaveText(["300-399"]);
    });

    test("keeps the saved status codes on Edit, Clone and the next Add", async ({ page }) => {
        // Saved by an earlier version, which did not swap the code.
        await saveWebsocketMonitor(page, "200-299");
        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(page.locator("#url")).toHaveValue("ws://127.0.0.1:9");
        await expect(statusCodes(page)).toHaveText(["200-299"]);
        await page.goBack();
        await page.getByRole("link", { name: "Clone" }).click();
        await expect(page.locator("#url")).toHaveValue("ws://127.0.0.1:9");
        await expect(statusCodes(page)).toHaveText(["200-299"]);

        await saveWebsocketMonitor(page, "1000");
        await page.getByRole("link", { name: "Clone" }).click();
        await expect(page.locator("#url")).toHaveValue("ws://127.0.0.1:9");
        await expect(statusCodes(page)).toHaveText(["1000"]);

        await addInApp(page, "http");
        await expect(statusCodes(page)).toHaveText(["200-299"]);
    });

    test("shows the saved type and codes when the user chose a type before they arrived", async ({ page }) => {
        const type = page.getByTestId("monitor-type-select");
        const errors: Array<string> = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
            if (message.type() === "error") {
                errors.push(message.text());
            }
        });
        const answer = await holdSavedMonitor(page);
        await page.goto("./add");
        await saveWebsocketMonitor(page, "200-299");

        for (const form of ["Edit", "Clone"]) {
            await page.getByRole("link", { name: form, exact: true }).click();
            await type.selectOption("websocket-upgrade");
            await type.selectOption("http");
            await type.selectOption("websocket-upgrade");
            await type.selectOption("keyword");
            await answer();
            await expect(type).toHaveValue("websocket-upgrade");
            await expect(page.locator("#url")).toHaveValue("ws://127.0.0.1:9");
            await expect(statusCodes(page)).toHaveText(["200-299"]);
            await page.goBack();
        }
        expect(errors).toEqual([]);
    });

    test("keeps the saved timeout when the user chose a type before it arrived", async ({ page }) => {
        const type = page.getByTestId("monitor-type-select");
        const timeout = page.locator("#timeout");
        const answer = await holdSavedMonitor(page);
        await page.goto("./add");

        await addInApp(page, "http");
        await page.locator("#url").fill("http://127.0.0.1:9");
        await timeout.fill("30");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        for (const form of ["Clone", "Edit"]) {
            await page.getByRole("link", { name: form, exact: true }).click();
            await type.selectOption("ping");
            await answer();
            await expect(page.locator("#url")).toHaveValue("http://127.0.0.1:9");
            await expect(timeout).toHaveValue("30");
            await page.goBack();
        }
    });

    test("keeps the saved conditions when the user chose a type before they arrived", async ({ page }) => {
        const type = page.getByTestId("monitor-type-select");
        const value = page.getByTestId("condition-value");
        const answer = await holdSavedMonitor(page);
        await page.goto("./add");

        await addInApp(page, "dns");
        await page.getByTestId("hostname-input").fill("fixture.test");
        await page.locator("#dns_resolve_server").fill("127.0.0.1");
        await page.getByTestId("add-condition-button").click();
        await value.fill("ns1.fixture.test");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        for (const form of ["Clone", "Edit"]) {
            await page.getByRole("link", { name: form, exact: true }).click();
            await type.selectOption("http");
            await answer();
            await expect(type).toHaveValue("dns");
            await expect(value).toHaveValue("ns1.fixture.test");
            await page.goBack();
        }
    });

    // The monitor is saved as an HTTP one, and answered as a Globalping one: a saved Globalping monitor would check
    // through the real Globalping API.
    for (const { subtype, values, protocol } of [
        { subtype: "dns", values: { protocol: "TCP", port: 5353, hostname: "fixture.test" }, protocol: "TCP" },
        { subtype: "http", values: { protocol: "HTTP2" }, protocol: "HTTP2" },
    ]) {
        test(`keeps a saved Globalping ${subtype} protocol when the user chose the type before it arrived`, async ({
            page,
        }) => {
            const answer = await holdSavedMonitor(page, { ...values, type: "globalping", subtype, location: "world" });
            await page.goto("./add");
            await addInApp(page, "http");
            await page.locator("#url").fill("http://127.0.0.1:9");
            await page.getByTestId("save-button").click();
            await page.waitForURL("**/dashboard/*");

            for (const form of ["Clone", "Edit"]) {
                await page.getByRole("link", { name: form, exact: true }).click();
                await page.getByTestId("monitor-type-select").selectOption("globalping");
                await answer();
                await expect(page.getByTestId("monitor-subtype-select")).toHaveValue(subtype);
                await expect(page.locator("#protocol")).toHaveValue(protocol);
                if (subtype === "dns") {
                    await expect(page.locator("#port")).toHaveValue("5353");
                }
                await page.goBack();
            }
        });
    }

    test("sets the Globalping protocol and port of the subtype that the user chose", async ({ page }) => {
        const subtype = page.getByTestId("monitor-subtype-select");
        const protocol = page.locator("#protocol");

        await addInApp(page, "globalping");
        await expect(protocol).toHaveValue("ICMP");
        await subtype.selectOption("dns");
        await expect(protocol).toHaveValue("UDP");
        await expect(page.locator("#port")).toHaveValue("53");
        await protocol.selectOption("TCP");
        await subtype.selectOption("ping");
        await expect(protocol).toHaveValue("ICMP");
        await protocol.selectOption("TCP");
        await expect(page.locator("#port")).toHaveValue("80");
    });

    test("keeps a saved keyword when the user chose Globalping before it arrived", async ({ page }) => {
        const answer = await holdSavedMonitor(page);
        await page.goto("./add");
        await addInApp(page, "keyword");
        await page.locator("#url").fill("http://127.0.0.1:9");
        await page.locator("#keyword").fill("needle");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        for (const form of ["Clone", "Edit"]) {
            await page.getByRole("link", { name: form, exact: true }).click();
            await page.getByTestId("monitor-type-select").selectOption("globalping");
            await page.getByTestId("monitor-subtype-select").selectOption("http");
            await answer();
            await expect(page.locator("#keyword")).toHaveValue("needle");
            await page.goBack();
        }
    });

    test("gives a cloned push monitor a token when the user chose Push before it arrived", async ({ page }) => {
        const url = page.locator("#push-url");
        const answer = await holdSavedMonitor(page);
        await page.goto("./add");
        await addInApp(page, "push");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        await page.getByRole("link", { name: "Clone" }).click();
        await page.getByTestId("monitor-type-select").selectOption("push");
        const chosenEarly = await url.inputValue();
        await answer();
        await expect(page.getByTestId("friendly-name-input")).not.toHaveValue("");
        await expect(url).toHaveValue(/\/api\/push\/[A-Za-z0-9]{32}\?/);
        await expect(url).not.toHaveValue(chosenEarly);
    });

    test("sets the new type's timeout and drops conditions when the user changes the type", async ({ page }) => {
        const type = page.getByTestId("monitor-type-select");
        const timeout = page.locator("#timeout");

        await addInApp(page, "http");
        await expect(timeout).toHaveValue("48");
        await page.locator("#url").fill("http://127.0.0.1:9");
        await timeout.fill("30");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        await page.getByRole("link", { name: "Edit", exact: true }).click();
        await expect(timeout).toHaveValue("30");
        await type.selectOption("ping");
        await expect(timeout).toHaveValue("10");
        await type.selectOption("http");
        await expect(timeout).toHaveValue("48");

        await type.selectOption("dns");
        await page.getByTestId("add-condition-button").click();
        await type.selectOption("mqtt");
        await expect(page.getByTestId("condition")).toHaveCount(0);
    });

    test("names the buttons beside Monitor Group and Docker Host, and labels RabbitMQ once", async ({ page }) => {
        await addInApp(page, "docker");
        await expect(
            page.getByRole("button", { name: "open modal to set up a new monitor group", exact: true })
        ).toBeVisible();
        await expect(page.getByRole("button", { name: "open modal to Set Up Docker Host", exact: true })).toBeVisible();

        await page.getByTestId("monitor-type-select").selectOption("rabbitmq");
        await expect(page.locator('label[for="rabbitmqUsername"]')).toHaveText("RabbitMQ Username");
    });

    test("offers to ignore TLS errors only for a Docker host that uses TLS", async ({ page }) => {
        await addInApp(page, "docker");
        for (const [type, address, isOffered] of [
            ["tcp", "https://127.0.0.1:2376", true],
            ["tcp", "tcp://127.0.0.1:2375", false],
            ["tcp", " https://127.0.0.1:2377", true],
            ["socket", "/var/run/docker.sock", false],
        ] as const) {
            await addDockerHost(page, type, address);
            await expect(ignoreDockerTls(page)).toBeVisible({ visible: isOffered });
        }
    });

    for (const [type, address] of [
        ["socket", "/var/run/docker.sock"],
        ["tcp", "http://127.0.0.1:9"],
    ] as const) {
        test(`does not keep a hidden choice to ignore TLS errors for ${address}`, async ({ page }) => {
            await addInApp(page, "http");
            await page.getByRole("checkbox", { name: "Ignore TLS/SSL errors for HTTPS websites" }).check();
            await page.getByTestId("monitor-type-select").selectOption("docker");
            await page.locator("#docker_container").fill("web");
            await addDockerHost(page, type, address);
            await expect(ignoreDockerTls(page)).toBeHidden();
            await page.getByTestId("save-button").click();
            await page.waitForURL("**/dashboard/*");
            const monitorURL = page.url();

            // The host gets TLS afterwards, so the monitor now offers the choice.
            await page.goto("./settings/docker-hosts");
            await page.locator(".dockerHost-list").getByRole("link", { name: "Edit" }).click();
            await saveDockerHost(page, "tcp", "https://127.0.0.1:9");
            await page.goto(monitorURL.replace("/dashboard/", "/edit/"));
            await expect(ignoreDockerTls(page)).toBeVisible();
            await expect(ignoreDockerTls(page)).not.toBeChecked();
        });
    }

    test("a page that has not received the Docker hosts yet keeps the choice to ignore TLS errors", async ({
        page,
    }) => {
        let isHostListLate = false;
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            server.onMessage((message) => {
                if (!isHostListLate || JSON.parse(String(message)).event !== "dockerHostList") {
                    socket.send(message);
                }
            });
        });
        const open = async (path: string, isLate: boolean) => {
            isHostListLate = isLate;
            await page.goto(path);
        };
        const expectChoiceKept = async (id: string) => {
            await open(`./edit/${id}`, false);
            await expect(ignoreDockerTls(page)).toBeChecked();
        };
        const save = async () => {
            await page.getByTestId("save-button").click();
            await page.waitForURL("**/dashboard/*");
            return new URL(page.url()).pathname.split("/").pop()!;
        };

        await open("./add", false);
        await page.getByTestId("monitor-type-select").selectOption("group");
        await page.getByTestId("friendly-name-input").fill("target group");
        await save();
        await addInApp(page, "docker");
        await page.getByTestId("friendly-name-input").fill("container");
        await page.locator("#docker_container").fill("web");
        await addDockerHost(page, "tcp", "https://127.0.0.1:9");
        await ignoreDockerTls(page).check();
        const id = await save();

        await open(`./edit/${id}`, true);
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("container");
        await expect(ignoreDockerTls(page)).toBeHidden();
        await page.getByTestId("friendly-name-input").fill("renamed");
        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.")).toBeVisible();
        await expectChoiceKept(id);
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("renamed");

        await open(`./clone/${id}`, true);
        await expect(page.getByTestId("friendly-name-input")).toHaveValue(/renamed/u);
        await page.getByTestId("friendly-name-input").fill("copy");
        const copy = await save();
        expect(copy).not.toBe(id);
        await expectChoiceKept(copy);

        await open("./dashboard", true);
        const list = page.getByTestId("monitor-list");
        await list.getByText("renamed").dragTo(list.getByText("target group"));
        await expect(page.getByText("Saved.")).toBeVisible();
        await expectChoiceKept(id);
    });
});
