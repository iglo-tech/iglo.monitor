import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { defaultAppConfig } from "@/../test/app-config";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import { HttpListener } from "@/server/http-listener";
import { ListenerTls } from "@/server/listener-tls";
import { Realtime } from "@/server/realtime";
import { AppConfig } from "@/server/services/app-config";
import { FrontendFiles } from "@/server/services/frontend-files";
import { layerLoggingWith } from "@/server/services/logging";
import { Pushes } from "@/server/services/pushes";

test("a stop waits for the request that runs, ends the one that waits, and only then closes the database", async () => {
    const events: Array<string> = [];
    const lines: Array<string> = [];
    const pushStarted = Promise.withResolvers<void>();
    const pushReleased = Promise.withResolvers<void>();
    const pageAtGate = Promise.withResolvers<void>();

    const closed = Effect.sync((): void => {
        events.push("database closed");
    });
    const database = Layer.effectDiscard(Effect.addFinalizer(() => closed));
    const pushes = Layer.mock(Pushes, {
        receive: () =>
            Effect.promise(async () => {
                pushStarted.resolve();
                await pushReleased.promise;
                events.push("push done");
            }),
    });
    let requests = 0;
    const gate = Layer.effect(
        DatabaseMaintenance,
        Effect.map(DatabaseMaintenance, (real) => ({
            ...real,
            run: <A, E, R>(work: Effect.Effect<A, E, R>) =>
                Effect.suspend(() => {
                    requests += 1;
                    if (requests === 2) {
                        pageAtGate.resolve();
                    }
                    return real.run(work);
                }),
        }))
    ).pipe(Layer.provide(DatabaseMaintenance.layer));
    const services = Layer.mergeAll(
        pushes,
        gate,
        FrontendFiles.layerFrom(() => new Map([["index.html", import.meta.path]]), false),
        Layer.mock(Realtime, { adapter: new BunRealtimeAdapter() }),
        Layer.succeed(AppConfig, { ...defaultAppConfig, hostname: "127.0.0.1", port: 0 }),
        Layer.succeed(ListenerTls, { options: undefined })
    ).pipe(
        Layer.provideMerge(database),
        Layer.provideMerge(layerLoggingWith((_module, _level, ...parts) => void lines.push(parts.join(" "))))
    );
    const runtime = ManagedRuntime.make(HttpListener.layer.pipe(Layer.provideMerge(services)));
    const listener = await runtime.runPromise(HttpListener);
    try {
        await runtime.runPromise(listener.listen());
        const origin = lines.join("\n").replace("Listening on:  ", "");

        const push = fetch(`${origin}/api/push/one`);
        await pushStarted.promise;
        runtime.runFork(DatabaseMaintenance.use(({ finish }) => finish));
        await Bun.sleep(0);
        const page = fetch(`${origin}/dashboard`);
        await pageAtGate.promise;

        const disposed = runtime.dispose();
        expect((await page).status).toBe(500);
        expect(events).toEqual([]);
        pushReleased.resolve();
        await disposed;
        expect(events).toEqual(["push done", "database closed"]);
        // Its reply is lost here. The shutdown of the server waits for the replies before, see `finishReplies`.
        await push;
    } finally {
        pushReleased.resolve();
        await Effect.runPromise(listener.close);
        await runtime.dispose();
    }
});
