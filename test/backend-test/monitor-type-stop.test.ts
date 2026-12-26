import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import dgram from "node:dgram";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { makeRunner } from "@/../test/monitor-checks";
import { UP } from "@/constants";
import type { CheckedBeat } from "@/server/monitor-check";
import { prepareCheck } from "@/server/monitor-types/check";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let runner: ReturnType<typeof makeRunner>;
/** What happened, in order. */
let events: Array<string>;
let started: ReturnType<typeof Promise.withResolvers<void>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    await handlers.store.exec("INSERT INTO monitor (id, name, user_id, type) VALUES (1, 'Manual', 1, 'manual')");
    runner = makeRunner(handlers);
    events = [];
    started = Promise.withResolvers();
});

afterEach(() => handlers.dispose());

type MonitorType = Awaited<ReturnType<typeof handlers.server.getMonitorType>>;

/** Stops the monitor in the middle of its first check. */
async function stopDuring(type: MonitorType) {
    using _ = spyOn(handlers.server, "getMonitorType").mockResolvedValue(type);
    const monitor = await runner.load(1);
    if (!monitor) {
        throw new TypeError("There is no such monitor");
    }
    await runner.start(monitor);
    await started.promise;
    await runner.stop(monitor);
    events.push("stopped");
}

const results = () => handlers.store.getCell("SELECT COUNT(*) FROM heartbeat");

test("a stop interrupts the check of a rewritten type and waits until it has closed what it opened", async () => {
    const open = Effect.acquireRelease(
        Effect.sync(() => started.resolve()),
        () => Effect.andThen(Effect.sleep(20), () => Effect.sync(() => events.push("closed")))
    );
    await stopDuring({
        run: prepareCheck({ config: Schema.Struct({}), check: () => Effect.andThen(open, Effect.never) }),
    });
    expect(events).toEqual(["closed", "stopped"]);
    expect(await results()).toBe(0);
});

test("a stop waits until the check of an old type that ends itself on the signal has ended", async () => {
    await handlers.store.exec("UPDATE monitor SET type = 'real-browser', url = 'http://target.test' WHERE id = 1");
    await stopDuring({
        check: async (
            _monitor: unknown,
            beat: CheckedBeat,
            _server: unknown,
            _context: unknown,
            signal?: AbortSignal
        ) => {
            const aborted = Promise.withResolvers<void>();
            signal?.addEventListener("abort", () => aborted.resolve());
            started.resolve();
            await aborted.promise;
            await Bun.sleep(20);
            events.push("closed");
            beat.status = UP;
        },
    });
    expect(events).toEqual(["closed", "stopped"]);
    expect(await results()).toBe(0);
});

test("a stop does not wait for the check of another old type", async () => {
    const release = Promise.withResolvers<void>();
    await stopDuring({
        check: async () => {
            started.resolve();
            await release.promise;
            events.push("closed");
        },
    });
    expect(events).toEqual(["stopped"]);
    expect(await results()).toBe(0);
    release.resolve();
});

test("a stop ends a running RADIUS check and stores nothing", async () => {
    const silent = dgram.createSocket("udp4");
    silent.on("message", () => started.resolve());
    await new Promise<void>((resolve) => {
        silent.bind(0, "127.0.0.1", resolve);
    });
    await handlers.store.exec(
        "UPDATE monitor SET type = 'radius', hostname = '127.0.0.1', port = ?, timeout = 60, radius_secret = 's' WHERE id = 1",
        [silent.address().port]
    );
    try {
        const monitor = await runner.load(1);
        if (!monitor) {
            throw new TypeError("There is no such monitor");
        }
        await runner.start(monitor);
        await started.promise;
        await runner.stop(monitor);
        expect(await results()).toBe(0);
    } finally {
        silent.close();
    }
});
