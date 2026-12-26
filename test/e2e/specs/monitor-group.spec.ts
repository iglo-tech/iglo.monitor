import { expect, test } from "@playwright/test";
import type { Page, WebSocketRoute } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";

import { login, openAddFormInApp, restoreSqliteSnapshot, stopSmoothScrolling, openFromDetails } from "../util-test";
import { dataDir } from "../../../config/playwright.config";
import { addTag, formTags } from "../tag-helpers";

const groupName = "Production";

interface StoredMonitor {
    name: string;
    type: string;
    active: number;
    parent: string | null;
    notifications: string | null;
}

function storedMonitors(): Array<StoredMonitor> {
    const sql =
        "SELECT m.name, m.type, m.active, p.name AS parent, " +
        "(SELECT group_concat(n.name) FROM monitor_notification mn " +
        "JOIN notification n ON n.id = mn.notification_id WHERE mn.monitor_id = m.id) AS notifications " +
        "FROM monitor m LEFT JOIN monitor p ON p.id = m.parent ORDER BY m.id";
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'db.run("PRAGMA busy_timeout = 5000");',
        "console.log(JSON.stringify(db.query(process.argv[2]).all()));",
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), sql], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const monitors: Array<StoredMonitor> = JSON.parse(result.stdout);
    return monitors;
}

async function addNotification(page: Page, name: string, ...switches: Array<string>) {
    const modal = page.locator(".modal").filter({ has: page.locator("#notification-type") });

    await page.getByRole("button", { name: "Set Up Notification" }).click();
    await expect(page.getByLabel("Notification Type")).toBeFocused();
    await page.getByLabel("Notification Type").selectOption("webhook");
    await page.getByLabel("Friendly Name").fill(name);
    await page.locator("#webhook-url").fill("http://127.0.0.1:9/");
    await page.locator("#webhook-request-body").selectOption("json");
    for (const label of switches) {
        await modal.locator(".form-check").filter({ hasText: label }).getByRole("checkbox").check();
    }
    await modal.getByRole("button", { name: "Save" }).click();
    await expect(modal).toBeHidden();
}

async function fillMonitor(page: Page, name: string) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill(name);
}

async function chooseNewGroup(page: Page) {
    await page
        .locator(".input-group", { has: page.locator("#monitorGroupSelector") })
        .getByRole("button")
        .click();
    await page.getByLabel("Group Name").fill(groupName);
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect(page.getByLabel("Group Name")).toBeHidden();
}

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args: Array<{ type?: string; interval?: number }>;
}

type Forward = (data: string) => void;
type Intercept = (frame: Frame, data: string, forward: Forward) => void;

async function interceptSocket(page: Page, toServer: Intercept, toPage?: Intercept) {
    await page.routeWebSocket(/./, (socket: WebSocketRoute) => {
        const server = socket.connectToServer();
        socket.onMessage((data) => {
            toServer(JSON.parse(String(data)), String(data), (message) => server.send(message));
        });
        if (toPage) {
            server.onMessage((data) => {
                toPage(JSON.parse(String(data)), String(data), (message) => socket.send(message));
            });
        }
    });
}

/**
 * Makes the server reject the first matching save by sending it an invalid interval.
 */
function rejectFirst(event: string): Intercept {
    let rejected = false;
    return (frame, data, forward) => {
        const [monitor] = frame.args;
        if (!rejected && frame.event === event && monitor && monitor.type !== "group") {
            rejected = true;
            monitor.interval = 0;
            forward(JSON.stringify(frame));
        } else {
            forward(data);
        }
    };
}

async function open(page: Page) {
    await page.goto("./settings/notifications");
    const settings = page.getByRole("button", { name: "Set Up Notification" });
    await expect(page.getByPlaceholder("Username").or(settings)).toBeVisible();
    if (await page.getByPlaceholder("Username").isVisible()) {
        await login(page);
        await page.goto("./settings/notifications");
        await expect(settings).toBeVisible();
    }
}

async function startTarget() {
    const paths: Array<string> = [];
    const server = createServer((request, response) => {
        paths.push(request.url ?? "");
        response.end("ok");
    });
    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = address !== null && typeof address === "object" ? address.port : 0;
    return { paths, server, url: `http://127.0.0.1:${port}` };
}

async function save(page: Page) {
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
}

async function addPausedGroupWithChild(page: Page, childUrl: string) {
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("group");
    await page.getByTestId("friendly-name-input").fill("Old group");
    await save(page);

    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("http");
    await page.getByTestId("friendly-name-input").fill("child");
    await page.getByTestId("url-input").fill(childUrl);
    await page.locator("#monitorGroupSelector").selectOption({ label: "Old group" });
    await save(page);
    const childPage = page.url();

    await page.goto("./dashboard/1");
    await page.getByRole("button", { name: "Pause" }).click();
    await page.getByRole("button", { name: "Yes" }).click();
    await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();

    await page.goto(childPage);
    await openFromDetails(page, "Edit");
    await expect(page.getByTestId("friendly-name-input")).toHaveValue("child");
}

function activeByName() {
    return Object.fromEntries(storedMonitors().map((monitor) => [monitor.name, monitor.active]));
}

test.describe("Group created from the monitor form", () => {
    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.goto("./settings/notifications");
        await expect(
            page.getByPlaceholder("Username").or(page.getByRole("button", { name: "Set Up Notification" }))
        ).toBeVisible();
    });

    test("stores the group and its child, with default notifications on the group", async ({ page }) => {
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
            await page.goto("./settings/notifications");
        }
        await addNotification(page, "Default alerts", "Default enabled");
        await addNotification(page, "Optional alerts");

        await fillMonitor(page, "child");
        await chooseNewGroup(page);
        await page.getByLabel("Default alerts").uncheck();
        await page.getByLabel("Optional alerts").check();
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");
        await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();

        await expect.poll(storedMonitors).toEqual([
            { name: groupName, type: "group", active: 1, parent: null, notifications: "Default alerts" },
            { name: "child", type: "manual", active: 1, parent: groupName, notifications: "Optional alerts" },
        ]);
    });

    test("moves an existing monitor into a new group", async ({ page }) => {
        if (await page.getByPlaceholder("Username").isVisible()) {
            await login(page);
        }
        await fillMonitor(page, "child");
        await page.getByTestId("save-button").click();
        await page.waitForURL("**/dashboard/*");

        await openFromDetails(page, "Edit");
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("child");
        await chooseNewGroup(page);
        await page.getByTestId("save-button").click();

        await expect.poll(storedMonitors).toEqual([
            { name: "child", type: "manual", active: 1, parent: groupName, notifications: null },
            { name: groupName, type: "group", active: 1, parent: null, notifications: null },
        ]);
    });

    test("reuses the stored group when saving the child is retried", async ({ page }) => {
        await interceptSocket(page, rejectFirst("add"));
        await open(page);

        await fillMonitor(page, "child");
        await chooseNewGroup(page);
        await page.getByTestId("save-button").click();
        await expect(page.getByText(/Interval must be an integer/)).toBeVisible();
        await save(page);

        await expect.poll(storedMonitors).toEqual([
            { name: groupName, type: "group", active: 1, parent: null, notifications: null },
            { name: "child", type: "manual", active: 1, parent: groupName, notifications: null },
        ]);
    });

    test("checks the new URL at once after moving a monitor out of a paused group", async ({ page }) => {
        const target = await startTarget();
        await open(page);
        try {
            await addPausedGroupWithChild(page, `${target.url}/old`);
            await page.getByTestId("url-input").fill(`${target.url}/new`);
            await chooseNewGroup(page);
            await page.getByTestId("save-button").click();

            await expect.poll(() => target.paths).toContain("/new");
        } finally {
            target.server.close();
        }
    });

    test("restarts a running monitor when it is moved into a new group", async ({ page }) => {
        const target = await startTarget();
        await open(page);
        try {
            await page.goto("./add");
            await page.getByTestId("monitor-type-select").selectOption("http");
            await page.getByTestId("friendly-name-input").fill("child");
            await page.getByTestId("url-input").fill(`${target.url}/old`);
            await save(page);
            await expect.poll(() => target.paths).toContain("/old");

            await openFromDetails(page, "Edit");
            await expect(page.getByTestId("friendly-name-input")).toHaveValue("child");
            await page.getByTestId("url-input").fill(`${target.url}/new`);
            await chooseNewGroup(page);
            await page.getByTestId("save-button").click();

            await expect.poll(() => target.paths).toContain("/new");
        } finally {
            target.server.close();
        }
    });

    test("keeps the input and leaves other groups paused when an edit is rejected", async ({ page }) => {
        await interceptSocket(page, rejectFirst("editMonitor"));
        await open(page);
        await addPausedGroupWithChild(page, "http://127.0.0.1:9/");

        await page.getByTestId("friendly-name-input").fill("renamed");
        await chooseNewGroup(page);
        await page.getByTestId("save-button").click();
        await expect(page.getByText(/Interval must be an integer/)).toBeVisible();
        await expect(page.getByTestId("save-button")).toBeEnabled();
        // The old form sent a resume two seconds after the reply.
        await page.waitForTimeout(3000);
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("renamed");
        expect(activeByName()).toEqual({ "Old group": 0, child: 1, [groupName]: 1 });

        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true }).last()).toBeVisible();
        expect(storedMonitors().map((monitor) => [monitor.name, monitor.parent])).toEqual([
            ["Old group", null],
            ["renamed", groupName],
            [groupName, null],
        ]);
        expect(activeByName()["Old group"]).toBe(0);
    });

    test("starts the group without depending on a later resume", async ({ page }) => {
        await interceptSocket(page, (frame, data, forward) => {
            if (frame.event !== "resumeMonitor") {
                forward(data);
            }
        });
        await open(page);

        await fillMonitor(page, "child");
        await chooseNewGroup(page);
        await save(page);
        await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();

        expect(activeByName()).toEqual({ [groupName]: 1, child: 1 });
    });

    test("saves what was checked if the form changes while the group is stored", async ({ page }) => {
        let heldID: string | undefined = undefined;
        let release: (() => void) | undefined = undefined;
        const sent: Array<unknown> = [];
        await interceptSocket(
            page,
            (frame, data, forward) => {
                if (frame.event === "add") {
                    if (frame.args[0]?.type === "group") {
                        heldID = frame.id;
                    } else {
                        sent.push(frame.args[0]);
                    }
                }
                forward(data);
            },
            (frame, data, forward) => {
                if (frame.type === "reply" && heldID !== undefined && frame.id === heldID) {
                    release = () => forward(data);
                } else {
                    forward(data);
                }
            }
        );
        await open(page);

        await page.goto("./add");
        await page.getByTestId("monitor-type-select").selectOption("real-browser");
        await page.getByTestId("friendly-name-input").fill("child");
        await page.getByTestId("url-input").fill("http://127.0.0.1:9/");
        await chooseNewGroup(page);
        await page.getByTestId("save-button").click();
        await expect.poll(() => release !== undefined).toBe(true);

        await page.getByLabel("Use a Remote Browser").check();
        await page.getByTestId("url-input").fill("not a URL");
        await page.getByTestId("friendly-name-input").fill("unchecked");
        release!();
        await page.waitForURL("**/dashboard/*");

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ name: "child", url: "http://127.0.0.1:9/", remote_browser: null });
        expect(storedMonitors().map((monitor) => [monitor.name, monitor.parent])).toEqual([
            [groupName, null],
            ["child", groupName],
        ]);
    });

    for (const [reply, heldType, stored] of [
        ["group", "group", [groupName]],
        ["monitor", "manual", [groupName, "child"]],
    ] as const) {
        test(`ignores a late ${reply} reply after another form is opened`, async ({ page }) => {
            let heldID: string | undefined = undefined;
            let release: (() => void) | undefined = undefined;
            await interceptSocket(
                page,
                (frame, data, forward) => {
                    if (frame.event === "add" && frame.args[0]?.type === heldType) {
                        heldID = frame.id;
                    }
                    forward(data);
                },
                (frame, data, forward) => {
                    if (frame.type === "reply" && heldID !== undefined && frame.id === heldID) {
                        release = () => forward(data);
                    } else {
                        forward(data);
                    }
                }
            );
            await open(page);

            await fillMonitor(page, "child");
            await chooseNewGroup(page);
            await page.getByTestId("save-button").click();
            await expect.poll(() => release !== undefined).toBe(true);
            await expect(page.locator("#monitorGroupSelector")).toBeDisabled();

            await openAddFormInApp(page);
            await page.getByTestId("friendly-name-input").fill("another");
            release!();
            await page.waitForTimeout(3000);

            expect(new URL(page.url()).pathname).toBe("/add");
            await expect(page.getByTestId("friendly-name-input")).toHaveValue("another");
            await expect(page.getByTestId("save-button")).toBeEnabled();
            expect(storedMonitors().map((monitor) => monitor.name)).toEqual(stored);
        });
    }
});

function storedTags(): Array<string> {
    const sql =
        "SELECT m.name || ': ' || t.name AS entry FROM monitor_tag mt " +
        "JOIN monitor m ON m.id = mt.monitor_id JOIN tag t ON t.id = mt.tag_id ORDER BY m.id, t.name";
    const script = [
        'import { Database } from "bun:sqlite";',
        "const db = new Database(process.argv[1]);",
        'db.run("PRAGMA busy_timeout = 5000");',
        "console.log(JSON.stringify(db.query(process.argv[2]).all().map((row) => row.entry)));",
        "db.close();",
    ].join(" ");
    const result = spawnSync("bun", ["-e", script, path.join(dataDir, "kuma.db"), sql], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    const entries: Array<string> = JSON.parse(result.stdout);
    return entries;
}

async function replaceTagOfNewMonitor(page: Page) {
    await fillMonitor(page, "child");
    await addTag(page, "removeme");
    await save(page);
    await openFromDetails(page, "Edit");
    await expect(formTags(page)).toHaveText(["removeme"]);
    await formTags(page).locator(".btn-remove").click();
    await addTag(page, "addme");
}

test("dragging a monitor into a group after filtering by status sends and changes only the group", async ({ page }) => {
    const edits: Array<unknown> = [];
    page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => {
            const { event, args }: Frame = JSON.parse(String(payload));
            if (event === "editMonitor") {
                edits.push(args);
            }
        });
    });
    await restoreSqliteSnapshot();
    await page.goto("./add");
    await login(page);
    await fillMonitor(page, "dragged");
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
    const id = Number(new URL(page.url()).pathname.split("/").pop());
    await page.goto("./add");
    await page.getByTestId("monitor-type-select").selectOption("group");
    await page.getByTestId("friendly-name-input").fill(groupName);
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");
    const groupID = Number(new URL(page.url()).pathname.split("/").pop());
    const before = storedMonitors();

    await page.goto("./dashboard");
    const list = page.getByTestId("monitor-list");
    const status = page.locator(".dropdown", { has: page.getByRole("button", { name: "Status" }) });
    await status.getByRole("button").click();
    const filters = page.locator(".filter-dropdown-menu.open .dropdown-item");
    await filters.filter({ hasText: "Down" }).click();
    await expect(list.getByText("dragged")).toBeHidden();
    await filters.filter({ hasText: "Down" }).click();
    await filters.filter({ hasText: "Pending" }).click();
    await expect(list.getByText("dragged")).toBeVisible();
    await filters.filter({ hasText: "Pending" }).click();
    await expect(list.getByText(groupName)).toBeVisible();

    // The open menu covers the list.
    await page.locator(":focus").blur();
    await expect(filters).toHaveCount(0);
    await list.getByText("dragged").dragTo(list.getByText(groupName));
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    expect(edits).toEqual([[{ id, parent: groupID }]]);
    expect(storedMonitors()).toEqual(
        before.map((monitor) => (monitor.name === "dragged" ? { ...monitor, parent: groupName } : monitor))
    );
});

test.describe("Tags of a saved monitor", () => {
    test.beforeEach(async () => {
        await restoreSqliteSnapshot();
    });

    test("keeps tag changes through a rejected edit and stores each once", async ({ page }) => {
        await interceptSocket(page, rejectFirst("editMonitor"));
        await open(page);
        await replaceTagOfNewMonitor(page);
        await page.getByTestId("friendly-name-input").fill("renamed");

        await page.getByTestId("save-button").click();
        await expect(page.getByText(/Interval must be an integer/)).toBeVisible();
        await expect(page.getByTestId("save-button")).toBeEnabled();
        await expect(formTags(page)).toHaveText(["addme"]);
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("renamed");
        expect(storedTags()).toEqual(["child: removeme"]);

        await page.getByTestId("save-button").click();
        await expect(page.getByText("Saved.", { exact: true }).last()).toBeVisible();
        await expect.poll(storedTags).toEqual(["renamed: addme"]);
        await expect(formTags(page)).toHaveText(["addme"]);
    });

    test("does not carry the staged changes of a rejected edit to another form", async ({ page }) => {
        await interceptSocket(page, rejectFirst("editMonitor"));
        await open(page);
        await replaceTagOfNewMonitor(page);
        await page.getByTestId("save-button").click();
        await expect(page.getByText(/Interval must be an integer/)).toBeVisible();

        await stopSmoothScrolling(page);
        await page.getByRole("link", { name: "Add New Monitor" }).click();
        await expect(page.getByTestId("friendly-name-input")).toHaveValue("");
        await expect(formTags(page)).toHaveCount(0);
        await page.getByTestId("monitor-type-select").selectOption("manual");
        await page.getByTestId("friendly-name-input").fill("other");
        await save(page);
        expect(storedTags()).toEqual(["child: removeme"]);
    });

    test("resends only the tag change that failed after the monitor was saved", async ({ page }) => {
        let additions = 0;
        await interceptSocket(page, (frame, data, forward) => {
            if (frame.event === "addMonitorTag") {
                additions += 1;
            }
            // The second addition is the edit's: point it at a tag that does not exist.
            if (frame.event === "addMonitorTag" && additions === 2) {
                forward(JSON.stringify({ ...frame, args: [999_999, ...frame.args.slice(1)] }));
            } else {
                forward(data);
            }
        });
        await open(page);
        await replaceTagOfNewMonitor(page);

        await page.getByTestId("save-button").click();
        await expect(page.getByText("Tag not found.")).toBeVisible();
        await expect(page.getByTestId("save-button")).toBeEnabled();
        await expect(formTags(page).filter({ hasText: "addme" })).toHaveCount(1);

        await page.getByTestId("save-button").click();
        await expect.poll(storedTags).toEqual(["child: addme"]);
        await expect(formTags(page)).toHaveText(["addme"]);
    });

    for (const failing of ["addTag", "addMonitorTag"]) {
        test(`stores the other tags of a new monitor when the first ${failing} fails`, async ({ page }) => {
            const sent: Array<string> = [];
            await interceptSocket(page, (frame, data, forward) => {
                const first = frame.event === failing && !sent.includes(failing);
                sent.push(frame.event ?? "");
                if (!first) {
                    forward(data);
                } else if (failing === "addTag") {
                    // A tag without a colour is refused by the database.
                    forward(JSON.stringify({ ...frame, args: [{}] }));
                } else {
                    forward(JSON.stringify({ ...frame, args: [999_999, ...frame.args.slice(1)] }));
                }
            });
            await open(page);
            await fillMonitor(page, "source");
            for (const name of ["first", "second", "third"]) {
                await addTag(page, name);
            }
            await save(page);

            await expect.poll(storedTags).toEqual(["source: second", "source: third"]);
            expect(sent.filter((event) => event === "add")).toHaveLength(1);
            expect(sent.filter((event) => event === "addMonitorTag")).toHaveLength(failing === "addTag" ? 2 : 3);
        });
    }

    test("stores the tags of an added and a cloned monitor", async ({ page }) => {
        await open(page);
        await fillMonitor(page, "source");
        await addTag(page, "copied");
        await save(page);

        await openFromDetails(page, "Clone");
        await expect(formTags(page)).toHaveText(["copied"]);
        await page.getByTestId("friendly-name-input").fill("clone");
        await save(page);

        await expect.poll(storedTags).toEqual(["source: copied", "clone: copied"]);
    });
});
