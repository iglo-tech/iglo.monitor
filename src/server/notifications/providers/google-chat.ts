import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { addressOf, linkToApp, renderTemplate } from "@/server/notifications/message";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    googleChatWebhookURL: anySetting,
    googleChatUseTemplate: anySetting,
    googleChatTemplate: anySetting,
    googleChatMaxRetries: anySetting,
});

const TOO_MANY_REQUESTS = 429;
const MAX_TRIES = 10;

const paragraph = (text: string) => ({ textParagraph: { text } });

/** The message as a card, see https://developers.google.com/chat/api/guides/message-formats/basic */
const cardOf = Effect.fnUntraced(function* ({ text, monitor, heartbeat }: Message) {
    const change = heartbeat?.status === UP ? `✅ ${monitor?.name} is back online` : `🔴 ${monitor?.name} went down`;
    const title = monitor && heartbeat ? change : "iglo.monitor Alert";
    const address = addressOf(monitor);
    const link = yield* linkToApp(monitor);
    const widgets = [
        paragraph(`<b>Message:</b>\n${text}`),
        ...(heartbeat ? [paragraph(`<b>Time (${heartbeat.timezone}):</b>\n${heartbeat.localDateTime}`)] : []),
        ...(address ? [paragraph(`<b>Address:</b>\n${address}`)] : []),
        ...(link
            ? [{ buttonList: { buttons: [{ text: "Visit iglo.monitor", onClick: { openLink: { url: link } } }] } }]
            : []),
    ];
    return { fallbackText: title, cardsV2: [{ card: { header: { title }, sections: [{ widgets }] } }] };
});

export default defineProvider(
    "GoogleChat",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const body =
            settings.googleChatUseTemplate && settings.googleChatTemplate
                ? { text: yield* renderTemplate(String(settings.googleChatTemplate), message) }
                : yield* cardOf(message);

        // The API of the server accepts every value, also a negative number or a text.
        const configured = Math.ceil(Number(settings.googleChatMaxRetries));
        let tries = Math.min(Math.max(configured || 1, 1), MAX_TRIES);
        let isRefused = true;
        while (isRefused) {
            tries--;
            const { status } = yield* http.post(settings.googleChatWebhookURL, body, {
                // The last try fails with every other status than 2xx.
                ...(tries > 0 && { isAccepted: (code: number) => code === TOO_MANY_REQUESTS }),
            });
            isRefused = status === TOO_MANY_REQUESTS;
            if (isRefused) {
                yield* Effect.sleep(yield* Random.nextBetween(60_000, 180_000));
            }
        }
        return "Sent Successfully.";
    })
);
