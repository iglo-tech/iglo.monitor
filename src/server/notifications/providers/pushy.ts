import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ pushyAPIKey: anySetting, pushyToken: anySetting });

export default defineProvider(
    "pushy",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(`https://api.pushy.me/push?api_key=${String(settings.pushyAPIKey)}`, {
            to: settings.pushyToken,
            data: { message: "iglo.monitor" },
            notification: { body: text, badge: 1, sound: "ping.aiff" },
        });
        return "Sent Successfully.";
    })
);
