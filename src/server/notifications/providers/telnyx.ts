import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    telnyxPhoneNumber: anySetting,
    telnyxToNumber: anySetting,
    telnyxMessagingProfileId: anySetting,
    telnyxApiKey: anySetting,
});

export default defineProvider(
    "telnyx",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            "https://api.telnyx.com/v2/messages",
            {
                from: settings.telnyxPhoneNumber,
                to: settings.telnyxToNumber,
                text,
                ...(Boolean(settings.telnyxMessagingProfileId) && {
                    messaging_profile_id: settings.telnyxMessagingProfileId,
                }),
            },
            {
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${String(settings.telnyxApiKey)}`,
                },
            }
        );
        return "Sent Successfully.";
    })
);
