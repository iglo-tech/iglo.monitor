import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    pushAPIKey: anySetting,
    pushTitle: anySetting,
    pushTimeSensitive: anySetting,
    pushChannel: anySetting,
    pushSound: anySetting,
});

export default defineProvider(
    "PushByTechulus",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { pushTitle } = settings;
        const hasTitle = (typeof pushTitle === "string" || Array.isArray(pushTitle)) && pushTitle.length > 0;
        yield* http.post(`https://push.techulus.com/api/v1/notify/${String(settings.pushAPIKey)}`, {
            title: hasTitle ? pushTitle : "iglo.monitor",
            body: text,
            timeSensitive: settings.pushTimeSensitive ?? true,
            ...(Boolean(settings.pushChannel) && { channel: settings.pushChannel }),
            ...(Boolean(settings.pushSound) && { sound: settings.pushSound }),
        });
        return "Sent Successfully.";
    })
);
