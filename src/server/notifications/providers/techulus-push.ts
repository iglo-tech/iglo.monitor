import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { answerOf, anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    pushAPIKey: anySetting,
    pushTitle: anySetting,
    pushTimeSensitive: anySetting,
    pushChannel: anySetting,
    pushSound: anySetting,
});

const Failed = Schema.Struct({ success: Schema.Literal(false) });
/** It has an answer for each device. One device is enough. */
const isRefusal = Schema.is(Schema.Union([Failed, Schema.Struct({ responses: Schema.NonEmptyArray(Failed) })]));

export default defineProvider(
    "PushByTechulus",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { pushTitle } = settings;
        const hasTitle = (typeof pushTitle === "string" || Array.isArray(pushTitle)) && pushTitle.length > 0;
        const response = yield* http.post(`https://push.techulus.com/api/v1/notify/${String(settings.pushAPIKey)}`, {
            title: hasTitle ? pushTitle : "iglo.monitor",
            body: text,
            timeSensitive: settings.pushTimeSensitive ?? true,
            ...(Boolean(settings.pushChannel) && { channel: settings.pushChannel }),
            ...(Boolean(settings.pushSound) && { sound: settings.pushSound }),
        });
        const answer = answerOf(response);
        if (isRefusal(answer)) {
            return yield* failWith("Techulus Push did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
