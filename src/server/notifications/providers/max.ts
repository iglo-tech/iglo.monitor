import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { renderTemplate } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, textOr } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    maxApiUrl: anySetting,
    maxBotToken: anySetting,
    maxChatID: anySetting,
    maxUseTemplate: anySetting,
    maxTemplate: anySetting,
    maxTemplateFormat: anySetting,
});

export default defineProvider(
    "max",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const address = yield* textOr(settings.maxApiUrl, "https://platform-api.max.ru");
        const template = settings.maxUseTemplate && settings.maxTemplate;
        const { maxTemplateFormat: format } = settings;
        yield* http.post(
            `${address.replace(/\/$/, "")}/messages?chat_id=${encodeURIComponent(String(settings.maxChatID))}`,
            template
                ? {
                      text: yield* renderTemplate(String(template), message),
                      ...(format !== "plain" && { format: format || undefined }),
                  }
                : { text: message.text },
            { headers: { Authorization: String(settings.maxBotToken), "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
