import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { renderTemplate } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider, textOr } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    vkteamsBaseUrl: anySetting,
    vkteamsBotToken: anySetting,
    vkteamsChatId: anySetting,
    vkteamsUseTemplate: anySetting,
    vkteamsTemplate: anySetting,
    vkteamsTemplateFormat: anySetting,
});

const isRefused = Schema.is(Schema.Struct({ ok: Schema.Literal(false) }));

export default defineProvider(
    "VKTeams",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const address = yield* textOr(settings.vkteamsBaseUrl, "https://myteam.mail.ru");
        const template = settings.vkteamsUseTemplate && settings.vkteamsTemplate;
        const { vkteamsTemplateFormat: format } = settings;
        const params = new URLSearchParams({
            token: String(settings.vkteamsBotToken),
            chatId: String(settings.vkteamsChatId),
            text: template ? yield* renderTemplate(String(template), message) : message.text,
        });
        if (template && format && format !== "plain") {
            params.set("parseMode", String(format));
        }
        const response = yield* http.get(`${address.replace(/\/$/, "")}/bot/v1/messages/sendText?${params.toString()}`);
        if (isRefused(answerOf(response))) {
            return yield* failWith("VKTeams API returned an error", response.data);
        }
        return "Sent Successfully.";
    })
);
