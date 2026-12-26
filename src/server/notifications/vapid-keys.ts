import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError, StoredValue } from "@/server/services/settings-store";

/** The keys with which the server signs a web push. */
export class VapidKeys extends Context.Service<
    VapidKeys,
    {
        /** A browser needs it to subscribe. The first call creates and stores the pair. */
        readonly publicKey: Effect.Effect<Exclude<StoredValue, undefined>, SettingsError>;
    }
>()("iglo.monitor/notifications/VapidKeys") {
    static readonly layer = Layer.effect(
        VapidKeys,
        Effect.gen(function* () {
            const settings = yield* SettingsStore;
            const creation = yield* Semaphore.make(1);
            const stored = settings.read("webpushPublicVapidKey");

            const create = Effect.gen(function* () {
                // Another call can have created it in the meantime.
                const existing = yield* stored;
                if (existing) {
                    return existing;
                }
                yield* Effect.logDebug("Generating new VAPID keys");
                const { default: webpush } = yield* Effect.promise(() => import("web-push"));
                const { publicKey, privateKey } = webpush.generateVAPIDKeys();
                yield* settings.set("webpushPublicVapidKey", publicKey, null);
                yield* settings.set("webpushPrivateVapidKey", privateKey, null);
                return publicKey;
            }).pipe(
                // One key of a pair is of no use without the other.
                Effect.uninterruptible,
                creation.withPermits(1),
                Effect.annotateLogs(logModule("webpush"))
            );

            return { publicKey: Effect.flatMap(stored, (key) => (key ? Effect.succeed(key) : create)) };
        })
    );
}
