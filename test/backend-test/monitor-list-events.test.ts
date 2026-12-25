import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import os from "node:os";
import {
    accounts,
    createSocketHandlers,
    withFakeMonitorLifecycle,
} from "@/../test/backend-test/socket-handler-harness";
import * as Effect from "effect/Effect";
import { MonitorRepository } from "@/server/repositories/monitors";
import { monitorSocketHandler } from "@/server/socket-handlers/monitor-socket-handler";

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
        const repository = await handlers.repositories.runPromise(MonitorRepository);
        const { relations } = repository;
        // The rows have been read by then.
        const reading = spyOn(repository, "relations").mockImplementationOnce((monitorIDs) =>
            Effect.andThen(
                Effect.promise(async () => {
                    await server.sendDeletedMonitor(admin.id, 2);
                }),
                relations(monitorIDs)
            )
        );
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
    const repository = await handlers.repositories.runPromise(MonitorRepository);
    const { relations } = repository;
    const reading = spyOn(repository, "relations").mockImplementationOnce((monitorIDs) =>
        Effect.andThen(
            Effect.promise(async () => {
                await server.sendDeletedMonitor(other.id, 1);
                await server.sendDeleteMonitorFromList({ userID: other.id }, 2);
                await server.sendDeleteMonitorFromList(socket, 2);
            }),
            relations(monitorIDs)
        )
    );
    const list = await server.sendMonitorList(socket);
    reading.mockRestore();
    expect(Object.keys(list)).toEqual(["1", "2"]);
});

/** A client that can delete monitors. Monitor 3 has the given type, and 4 and 5 are below it. */
async function connectWithParent(type: string, ownerOfLast = admin.id) {
    const { repositories, server, settings, store } = handlers;
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, type, parent)
         VALUES (3, 'parent', ?, ?, NULL), (4, 'first', ?, 'manual', 3), (5, 'last', ?, 'manual', 3)`,
        [admin.id, type, admin.id, ownerOfLast]
    );
    const client = await handlers.connect();
    await client.loginAs(admin);
    const runtime = withFakeMonitorLifecycle(store, repositories, async () => {});
    monitorSocketHandler(client.socket, store, runtime, server, settings, os.tmpdir());
    client.received.length = 0;
    return client;
}

const parents = () => handlers.store.getAll("SELECT id, parent FROM monitor WHERE id > 2 ORDER BY id");

test("a monitor of another account below a group of an old database is not sent to the owner of the group", async () => {
    const client = await connectWithParent("group", other.id);
    expect(await client.request("deleteMonitor", 3, false)).toMatchObject({ ok: true });
    const [list, ...more] = client.received.filter((message) => message.includes("updateMonitorIntoList"));
    expect(list).toContain('"first"');
    expect(list).not.toContain('"last"');
    expect(more).toEqual([]);
});

test("the deletion of a monitor that is no group keeps the monitors below it", async () => {
    const client = await connectWithParent("manual");
    expect(await client.request("deleteMonitor", 3, true)).toMatchObject({ ok: true });
    expect(await parents()).toEqual([
        { id: 4, parent: null },
        { id: 5, parent: null },
    ]);
});

test("a group that cannot be deleted because of another program says so and keeps its monitors", async () => {
    const client = await connectWithParent("group");
    await handlers.store.exec("PRAGMA busy_timeout = 20");
    using program = new Database(handlers.dataPaths.sqlitePath);
    program.run("BEGIN IMMEDIATE");
    expect(await client.request("deleteMonitor", 3, false)).toEqual({
        ok: false,
        msg: "Another program is using the database. Try again.",
    });
    program.run("ROLLBACK");
    expect(await parents()).toEqual([
        { id: 3, parent: null },
        { id: 4, parent: 3 },
        { id: 5, parent: 3 },
    ]);
});
