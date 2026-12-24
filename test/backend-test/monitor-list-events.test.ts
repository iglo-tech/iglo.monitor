import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { accounts, createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import Monitor from "@/server/model/monitor";

const { admin, other } = accounts;
const socket = { userID: admin.id };

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    await handlers.store.exec("INSERT INTO monitor (id, name, user_id) VALUES (1, 'kept', ?), (2, 'deleted', ?)", [
        admin.id,
        admin.id,
    ]);
});

afterEach(() => handlers.dispose());

test.each(["monitorList", "updateMonitorIntoList"])(
    "a monitor that is deleted while %s is read is not in it",
    async (event) => {
        const { server } = handlers;
        const client = await handlers.connect();
        expect(await client.loginAs(admin)).toEqual({ ok: true });
        const preload: typeof Monitor.preparePreloadData = Monitor.preparePreloadData.bind(Monitor);
        // The rows have been read by then.
        const reading = spyOn(Monitor, "preparePreloadData").mockImplementationOnce(async (...args) => {
            await server.sendDeletedMonitor(admin.id, 2);
            return preload(...args);
        });
        client.received.length = 0;
        await (event === "monitorList"
            ? server.sendMonitorList(socket)
            : server.sendUpdateMonitorIntoList(socket, 1, 2));
        reading.mockRestore();

        expect(client.received).toHaveLength(2);
        expect(client.received[0]).toContain("deleteMonitorFromList");
        expect(client.received[1]).toContain(event);
        expect(client.received[1]).toContain("kept");
        expect(client.received[1]).not.toContain('"deleted"');

        client.received.length = 0;
        await server.sendUpdateMonitorIntoList(socket, 2);
        expect(client.received).toHaveLength(1);
    }
);

test("a delete that was refused, or of another account, takes no monitor out of a list that is read", async () => {
    const { server } = handlers;
    const preload: typeof Monitor.preparePreloadData = Monitor.preparePreloadData.bind(Monitor);
    const reading = spyOn(Monitor, "preparePreloadData").mockImplementationOnce(async (...args) => {
        await server.sendDeletedMonitor(other.id, 1);
        await server.sendDeleteMonitorFromList({ userID: other.id }, 2);
        await server.sendDeleteMonitorFromList(socket, 2);
        return preload(...args);
    });
    const list = await server.sendMonitorList(socket);
    reading.mockRestore();
    expect(Object.keys(list)).toEqual(["1", "2"]);
});
