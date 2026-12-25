import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { addTag } from "../tag-helpers";
import { login, restoreSqliteSnapshot } from "../util-test";

/** Sends a request over a connection of its own, as another client of the same account does. */
const requestFromElsewhere = (page: Page, event: string, arg: unknown) =>
    page.evaluate(
        async ({ event, arg }) => {
            const socket = new WebSocket(new URL("/ws", location.href.replace("http", "ws")));
            const request = (id: string, event: string, arg: unknown) =>
                new Promise<{ ok: boolean }>((resolve) => {
                    socket.addEventListener("message", ({ data }) => {
                        const message = JSON.parse(data);
                        if (message.type === "reply" && message.id === id) {
                            resolve(message.args[0]);
                        }
                    });
                    socket.send(JSON.stringify({ type: "event", id, event, args: [arg] }));
                });
            await new Promise((resolve) => {
                socket.addEventListener("open", resolve);
            });
            await request("login", "loginByToken", localStorage.token);
            const reply = await request("change", event, arg);
            socket.close();
            return reply;
        },
        { event, arg }
    );

test("the monitor list shows a tag that another client changed or deleted", async ({ page }) => {
    await restoreSqliteSnapshot();
    await page.goto("./add");
    await login(page);
    await page.getByTestId("monitor-type-select").selectOption("manual");
    await page.getByTestId("friendly-name-input").fill("Tagged");
    await addTag(page, "old tag");
    await page.getByTestId("save-button").click();
    await page.waitForURL("**/dashboard/*");

    const tags = page.getByTestId("monitor-list").locator(".tag-wrapper");
    await expect(tags).toHaveText(["old tag"]);

    const changed = { id: 1, name: "new tag", color: "#112233" };
    expect(await requestFromElsewhere(page, "editTag", changed)).toMatchObject({ ok: true });
    await expect(tags).toHaveText(["new tag"]);
    await expect(tags).toHaveCSS("background-color", "rgb(17, 34, 51)");

    expect(await requestFromElsewhere(page, "deleteTag", 1)).toMatchObject({ ok: true });
    await expect(tags).toHaveCount(0);
});
