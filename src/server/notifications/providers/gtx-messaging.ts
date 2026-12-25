import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    gtxMessagingApiKey: anySetting,
    gtxMessagingFrom: Schema.String,
    gtxMessagingTo: Schema.String,
});

export default defineProvider(
    "gtxmessaging",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const body = new URLSearchParams({
            from: settings.gtxMessagingFrom.trim(),
            to: settings.gtxMessagingTo.trim(),
            // The service shows these symbols as question marks.
            text: text.replaceAll("🔴 ", "").replaceAll("✅ ", ""),
        });
        yield* http.post(
            `https://rest.gtx-messaging.net/smsc/sendsms/${String(settings.gtxMessagingApiKey)}/json`,
            body
        );
        return "Sent Successfully.";
    })
);
