import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import webpush from "web-push";
import type { PushSubscription, VapidKeys } from "web-push";
import { failDelivery } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import { SettingsStore } from "@/server/services/settings-store";
import { sendWebPush } from "@/server/web-push-delivery";

const Settings = Schema.Struct({ subscription: anySetting });
const SUBJECT = "https://github.com/iglo-tech/iglo.monitor";

export default defineProvider(
    "Webpush",
    Settings,
    Effect.fnUntraced(
        function* ({ subscription }, { text }) {
            const stored = yield* SettingsStore;
            const { proxy } = yield* OutgoingHttp;
            const publicKey = yield* stored.read("webpushPublicVapidKey");
            const privateKey = yield* stored.read("webpushPrivateVapidKey");
            const request = yield* Effect.try(() => {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The library checks the keys.
                const keys = { publicKey, privateKey } as VapidKeys;
                // Without this, the library sends to an endpoint of GCM without a look at the keys.
                webpush.getVapidHeaders(SUBJECT, SUBJECT, keys.publicKey, keys.privateKey, "aes128gcm");
                return webpush.generateRequestDetails(
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The library checks the subscription.
                    subscription as PushSubscription,
                    JSON.stringify({ title: "iglo.monitor", body: text }),
                    { vapidDetails: { subject: SUBJECT, ...keys } }
                );
            });
            return yield* sendWebPush(request, proxy && Redacted.value(proxy)).pipe(Effect.as("Sent Successfully."));
        },
        Effect.catchTag(["SettingsError", "UnknownError", "WebPushFailed"], ({ cause }) => failDelivery(cause))
    )
);
