import { expect, test } from "@playwright/test";

import { login, restoreSqliteSnapshot } from "../util-test";

for (const updated of [true, false]) {
    test(`an open page ${updated ? "loads the new version" : "stays"} when the server comes back ${updated ? "updated" : "unchanged"}`, async ({
        page,
    }) => {
        await restoreSqliteSnapshot();
        const sockets: Array<{ close: () => Promise<void> }> = [];
        let version: string | null = null;
        let informed = 0;
        await page.routeWebSocket(/\/ws$/, (socket) => {
            const server = socket.connectToServer();
            sockets.push(socket);
            server.onMessage((message) => {
                const sent = JSON.parse(String(message));
                if (sent.event !== "info") {
                    socket.send(message);
                    return;
                }
                informed += 1;
                const [info] = sent.args;
                socket.send(JSON.stringify({ ...sent, args: [{ ...info, version: version ?? info.version }] }));
            });
        });
        await page.goto("./add");
        await login(page);
        await expect.poll(() => informed).toBe(1);
        await page.evaluate(() => {
            document.body.dataset.opened = "before";
        });

        if (updated) {
            version = "999.0.0";
        }
        await sockets.at(-1)?.close();

        await expect.poll(() => informed).toBeGreaterThan(1);
        await expect(page.getByTestId("monitor-type-select")).toBeVisible();
        const opened = page.locator("body[data-opened]");
        await expect(opened).toHaveCount(updated ? 0 : 1);
    });
}
