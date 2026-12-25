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

export default defineProvider(
    "Webpush",
    Settings,
    Effect.fnUntraced(
        function* ({ subscription }, { text }) {
            const stored = yield* SettingsStore;
            const { proxy } = yield* OutgoingHttp;
            const keys = {
                publicKey: yield* stored.read("webpushPublicVapidKey"),
                privateKey: yield* stored.read("webpushPrivateVapidKey"),
            };
            const request = yield* Effect.try(() =>
                webpush.generateRequestDetails(
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The library checks the subscription and the keys.
                    subscription as PushSubscription,
                    JSON.stringify({ title: "iglo.monitor", body: text }),
                    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- See above.
                    { vapidDetails: { subject: "https://github.com/iglo-tech/iglo.monitor", ...(keys as VapidKeys) } }
                )
            );
            return yield* sendWebPush(request, proxy && Redacted.value(proxy)).pipe(Effect.as("Sent Successfully."));
        },
        Effect.catchTag(["SettingsError", "UnknownError", "WebPushFailed"], ({ cause }) => failDelivery(cause))
    )
);
