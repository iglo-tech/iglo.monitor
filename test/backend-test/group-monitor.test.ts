import { afterEach, beforeEach, expect, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { checksOf } from "@/../test/monitor-checks";
import { loadMonitor } from "@/../test/monitors";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    await handlers.store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (1, 'Group', 1, 'group')");
});

afterEach(() => handlers.dispose());

interface Child {
    name: string | null;
    results: ReadonlyArray<number>;
    active?: number;
}

const up: Child = { name: "up", results: [DOWN, UP] };
const down: Child = { name: "down", results: [UP, DOWN] };
const nameless: Child = { name: null, results: [DOWN] };
const pending: Child = { name: "pending", results: [UP, PENDING] };
const unchecked: Child = { name: "unchecked", results: [] };
const maintained: Child = { name: "maintained", results: [MAINTENANCE] };
const paused: Child = { name: "paused", results: [DOWN], active: 0 };

test.each<[ReadonlyArray<Child>, number, string]>([
    [[], PENDING, "Group empty"],
    [[up, maintained, paused], UP, "All children up and running"],
    [[paused], UP, "All children up and running"],
    [[up, pending, unchecked], PENDING, "Pending child monitors: pending, unchecked"],
    [[up, down, nameless], DOWN, "Child monitors down: down, #12"],
    [[down, pending], DOWN, "Child monitors down: down; pending: pending"],
])("a group is as well as the last results of its monitors %#", async (children, status, msg) => {
    const { heartbeats, server, store } = handlers;
    for (const [index, { name, results, active = 1 }] of children.entries()) {
        const id = 10 + index;
        await store.exec(
            "INSERT INTO monitor (id, name, user_id, type, parent, active) VALUES (?, ?, 1, 'manual', 1, ?)",
            [id, name, active]
        );
        for (const result of results) {
            await store.exec("INSERT INTO heartbeat (monitor_id, status, time) VALUES (?, ?, '2026-08-07 12:00:00')", [
                id,
                result,
            ]);
        }
    }
    await checksOf(await loadMonitor(store, 1), { heartbeats, server })();
    expect(await store.getRow("SELECT status, msg FROM heartbeat WHERE monitor_id = 1")).toEqual({ status, msg });
});

test("a monitor in a loop with the group is not one of its monitors", async () => {
    const { heartbeats, server, store } = handlers;
    await store.exec(
        "INSERT INTO monitor (id, name, user_id, type, parent) VALUES (2, 'loop', 1, 'group', 1), (3, 'child', 1, 'manual', 1)"
    );
    await store.exec("UPDATE monitor SET parent = 2 WHERE id = 1");
    await store.exec(
        "INSERT INTO heartbeat (monitor_id, status, time) VALUES (2, 0, '2026-08-07 12:00:00'), (3, 1, '2026-08-07 12:00:00')"
    );
    await checksOf(await loadMonitor(store, 1), { heartbeats, server })();
    expect(await store.getCell("SELECT msg FROM heartbeat WHERE monitor_id = 1")).toBe("All children up and running");
});
