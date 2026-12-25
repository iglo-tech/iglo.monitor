import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { renderTemplate } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, textOr } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    evolutionApiUrl: anySetting,
    evolutionAuthToken: anySetting,
    evolutionInstanceName: anySetting,
    evolutionRecipient: anySetting,
    evolutionUseCustomMessage: anySetting,
    evolutionCustomMessage: anySetting,
});

export default defineProvider(
    "evolution",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const address = yield* textOr(settings.evolutionApiUrl, "https://evolapicloud.com/");
        const { evolutionCustomMessage: template } = settings;
        const hasTemplate = settings.evolutionUseCustomMessage && typeof template === "string" && template.trim();
        yield* http.post(
            `${address.replace(/([^/])\/+$/, "$1")}/message/sendText/${encodeURIComponent(String(settings.evolutionInstanceName))}`,
            {
                number: settings.evolutionRecipient,
                text: hasTemplate ? yield* renderTemplate(template, message) : message.text,
            },
            {
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    apikey: String(settings.evolutionAuthToken),
                },
            }
        );
        return "Sent Successfully.";
    })
);
