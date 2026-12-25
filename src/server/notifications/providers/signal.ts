import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { renderTemplate } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    signalURL: anySetting,
    signalNumber: anySetting,
    signalRecipients: Schema.String,
    signalUseTemplate: anySetting,
    signalTemplate: anySetting,
});

export default defineProvider(
    "signal",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        yield* http.post(settings.signalURL, {
            message: settings.signalUseTemplate
                ? yield* renderTemplate(String(settings.signalTemplate), message)
                : message.text,
            number: settings.signalNumber,
            recipients: settings.signalRecipients.replaceAll(/\s/g, "").split(","),
        });
        return "Sent Successfully.";
    })
);
