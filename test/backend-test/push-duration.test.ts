import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { answerPush } from "@/../test/monitor-checks";
import { UP } from "@/constants";

const { TZ } = process.env;
let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
});

afterEach(async () => {
    setSystemTime();
    if (TZ === undefined) {
        delete process.env.TZ;
    } else {
        process.env.TZ = TZ;
    }
    await handlers.dispose();
});

test.each([
    ["spring", "2026-03-29 01:59:59.000", "2026-03-29T03:00:01Z"],
    ["autumn", "2026-10-25 00:30:00.000", "2026-10-25T01:30:02Z"],
    // Read as local times, these two lie on both sides of the change.
    ["autumn, with UTC times that look like it", "2026-10-25 02:30:00.000", "2026-10-25T03:30:02Z"],
])("a push after the clock change in %s stores the time that has passed", async (_season, last, now) => {
    const { store, server, heartbeatData } = handlers;
    process.env.TZ = "Europe/Warsaw";
    await store.exec(
        "INSERT INTO monitor (id, name, user_id, type, push_token, interval) VALUES (1, 'push', 1, 'push', 'token', 7200)"
    );
    await store.exec("INSERT INTO heartbeat (monitor_id, status, time) VALUES (1, ?, ?)", [UP, last]);
    setSystemTime(new Date(now));
    const response = await answerPush(new Request("http://localhost/api/push/token"), { server, heartbeatData });
    expect(await response.json()).toEqual({ ok: true });
    expect(await store.getCol("SELECT duration FROM heartbeat ORDER BY id")).toEqual([
        0,
        (Date.parse(now) - Date.parse(`${last.replace(" ", "T")}Z`)) / 1000,
    ]);
});
