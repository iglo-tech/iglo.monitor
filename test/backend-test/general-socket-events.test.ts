import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { createVersionChecker } from "@/server/check-version";
import { generalSocketHandler } from "@/server/socket-handlers/general-socket-handler";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let client: Client;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    const { repositories, server, settings } = handlers;
    client = await handlers.connect();
    expect(await client.loginAs(accounts.admin)).toEqual({ ok: true });
    generalSocketHandler(client.socket, repositories, server, settings, createVersionChecker(settings));
    client.received.length = 0;
});

afterEach(() => handlers.dispose());

test("the timezone of the first browser is stored, and the client gets the new information", async () => {
    await handlers.repositories.runPromise(client.socket.dispatch("initServerTimezone", ["Asia/Tokyo"]));
    expect(await handlers.settings.get("initServerTimezone")).toBe(true);
    expect(await handlers.server.getTimezone()).toBe("Asia/Tokyo");
    expect(client.received.filter((message) => message.includes('"info"')).at(-1)).toContain("Asia/Tokyo");
});

test("a client disconnects the others of its account, but not itself or another account", async () => {
    const otherTab = await handlers.connect();
    const stranger = await handlers.connect();
    await otherTab.loginAs(accounts.admin);
    await stranger.loginAs(accounts.other);
    await handlers.repositories.runPromise(client.socket.dispatch("disconnectOtherSocketClients", []));
    expect([client, otherTab, stranger].map(({ socket }) => socket.connected)).toEqual([true, false, true]);
});

test("the games are sorted by their names", async () => {
    const { gameList = [] } = await client.request("getGameList");
    const names = gameList.map(({ pretty }) => pretty);
    expect(names.length).toBeGreaterThan(100);
    expect(names).toEqual([...names].sort((a, b) => Number(a > b) - Number(a < b)));
});

const testChrome = (executable: string | null) =>
    executable === null ? Promise.resolve("Chromium 1") : Promise.reject(new Error("not found"));

test("a test of Chromium answers with its version or with its error", async () => {
    const type = spyOn(handlers.server, "getMonitorType").mockImplementation(async () => ({ testChrome }));
    try {
        const found: unknown = await client.request("testChrome", null);
        expect(found).toEqual({
            ok: true,
            msg: { key: "foundChromiumVersion", values: ["Chromium 1"] },
        });
        expect(await client.request("testChrome", "/missing")).toEqual({ ok: false, msg: "not found" });
    } finally {
        type.mockRestore();
    }
});

test("every push example of the list has a text, and an unknown one is refused", async () => {
    const { list = [] } = await client.request("getPushExampleList");
    expect(list).not.toBeEmpty();
    for (const type of list) {
        expect(await client.request("getPushExample", type)).toEqual({
            ok: true,
            content: expect.any(String),
        });
    }
    expect(await client.request("getPushExample", "unknown")).toMatchObject({ ok: false });
});
