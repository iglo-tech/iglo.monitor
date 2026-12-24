import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import type { Maintenance } from "@/server/maintenance/maintenance";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;
let otherTab: Client;

const lists = ({ received }: Client) => received.filter((message) => message.includes('"maintenanceList"'));

beforeEach(async () => {
    // Between two starts of the window below, which is always open. Opening it again must not send a list of its own.
    setSystemTime(new Date("2026-12-24T10:30:00Z"));
    handlers = await createSocketHandlers();
    const { store, server, settings } = handlers;
    await settings.set("serverTimezone", "UTC", "general");
    await store.exec(
        `INSERT INTO maintenance (id, title, description, user_id, active, strategy, cron, duration, timezone)
         VALUES (1, 'Nightly', '', ?, 1, 'cron', '0 * * * *', 7200, 'SAME_AS_SERVER')`,
        [accounts.admin.id]
    );
    await server.loadMaintenanceList();
    client = await handlers.connect();
    otherTab = await handlers.connect();
    for (const tab of [client, otherTab]) {
        expect(await tab.loginAs(accounts.admin)).toMatchObject({ ok: true });
    }
    // Each login sends one to both tabs after its reply.
    while (lists(client).length < 2) {
        await Bun.sleep(1);
    }
    for (const tab of [client, otherTab]) {
        tab.received.length = 0;
    }
});

afterEach(async () => {
    setSystemTime();
    const started: Array<Maintenance> = Object.values(handlers.server.maintenanceList);
    for (const maintenance of started) {
        maintenance.stop();
    }
    await handlers.dispose();
});

const save = async (serverTimezone: string) => {
    expect(await client.request("setSettings", { serverTimezone, disableAuth: false }, "")).toMatchObject({ ok: true });
};

test.each([
    ["a new timezone", "Asia/Tokyo", "+09:00"],
    ["the same timezone", "UTC", "+00:00"],
])("saving the settings with %s sends one maintenance list with its times", async (_, timezone, offset) => {
    await save(timezone);
    for (const tab of [client, otherTab]) {
        expect(lists(tab)).toEqual([expect.stringContaining(offset)]);
    }
});

test("saving the settings sends the list again if the first try failed", async () => {
    spyOn(handlers.server, "sendMaintenanceListByUserID").mockRejectedValueOnce(new Error("not readable"));
    await save("Asia/Tokyo");
    expect(lists(client)).toEqual([expect.stringContaining("+09:00")]);
});
