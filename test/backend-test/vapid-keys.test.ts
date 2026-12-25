import { expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import webpush from "web-push";
import { VapidKeys } from "@/server/notifications/vapid-keys";
import { SettingsStore } from "@/server/services/settings-store";

const pair = { publicKey: "new public key", privateKey: "new private key" };

/** Asks for the public key `calls` times at once. Each write takes a moment. */
async function askForKey(stored: Map<string, string>, calls: number) {
    using generate = spyOn(webpush, "generateVAPIDKeys").mockReturnValue(pair);
    const settings = Layer.mock(SettingsStore, {
        read: (key) => Effect.sync(() => stored.get(key) ?? null),
        set: (key, value) =>
            Effect.delay(
                Effect.sync(() => void stored.set(key, String(value))),
                5
            ),
    });
    const keys = await Effect.runPromise(
        VapidKeys.use(({ publicKey }) =>
            Effect.all(
                Array.from({ length: calls }, () => publicKey),
                { concurrency: calls }
            )
        ).pipe(Effect.provide(VapidKeys.layer.pipe(Layer.provide(settings))))
    );
    return { keys, generated: generate.mock.calls.length };
}

test("the stored public key is used, and nothing is created", async () => {
    const stored = new Map([["webpushPublicVapidKey", "stored key"]]);
    expect(await askForKey(stored, 2)).toEqual({ keys: ["stored key", "stored key"], generated: 0 });
    expect(stored.size).toBe(1);
});

test("calls at the same time create and store one pair", async () => {
    const stored = new Map<string, string>();
    expect(await askForKey(stored, 3)).toEqual({ keys: Array(3).fill(pair.publicKey), generated: 1 });
    expect([...stored]).toEqual([
        ["webpushPublicVapidKey", pair.publicKey],
        ["webpushPrivateVapidKey", pair.privateKey],
    ]);
});

test("an interruption does not leave a public key without its private key", async () => {
    const stored = new Map<string, string>();
    const settings = Layer.mock(SettingsStore, {
        read: (key) => Effect.sync(() => stored.get(key) ?? null),
        set: (key, value) =>
            Effect.delay(
                Effect.sync(() => void stored.set(key, String(value))),
                20
            ),
    });
    const controller = new AbortController();
    const outcome = Effect.runPromise(
        VapidKeys.use(({ publicKey }) => publicKey).pipe(Effect.provide(VapidKeys.layer.pipe(Layer.provide(settings)))),
        { signal: controller.signal }
    ).then(
        () => "finished",
        () => "interrupted"
    );
    while (stored.size === 0) {
        await Bun.sleep(1);
    }
    controller.abort();
    expect(await outcome).toBe("interrupted");
    expect([...stored.keys()]).toEqual(["webpushPublicVapidKey", "webpushPrivateVapidKey"]);
});
