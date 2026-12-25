import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { renderTemplate } from "@/server/notifications/message";
import type { Message, MonitorDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    telegramServerUrl: anySetting,
    telegramBotToken: anySetting,
    telegramChatID: anySetting,
    telegramSendSilently: anySetting,
    telegramProtectContent: anySetting,
    telegramMessageThreadID: anySetting,
    telegramUseTemplate: anySetting,
    telegramTemplate: anySetting,
    telegramTemplateParseMode: anySetting,
});

/** https://core.telegram.org/bots/api#markdownv2-style */
const escapeText = (text: string) => text.replaceAll(/[_*[\]()~>#+\-=|{}.!\\]/g, String.raw`\$&`);

/** Escapes every text in a value. */
function escapeAll<A>(value: A): A;
// oxlint-disable-next-line quality/no-unknown-returns -- The overload above gives callers the type of what they pass in.
function escapeAll(value: unknown): unknown {
    if (typeof value === "string") {
        return escapeText(value);
    }
    if (Array.isArray(value)) {
        return value.map((item: unknown) => escapeAll(item));
    }
    return typeof value === "object" && value !== null
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, escapeAll(item)]))
        : value;
}

/** What a template can show for a test message, which has no monitor. It has no ID, which templates could show. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- A template reads it like a monitor, but it has no ID.
const testMonitor = escapeAll({
    name: "Monitor Name not available",
    hostname: "testing.hostname",
    url: "testing.hostname",
}) as MonitorDetails;

const escapeMessage = ({ text, monitor, heartbeat }: Message): Message => ({
    text: escapeAll(text),
    monitor: monitor ? escapeAll(monitor) : testMonitor,
    heartbeat: heartbeat && escapeAll(heartbeat),
});

export default defineProvider(
    "telegram",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const parseMode = settings.telegramTemplateParseMode;
        const text = settings.telegramUseTemplate
            ? yield* renderTemplate(
                  String(settings.telegramTemplate),
                  parseMode === "MarkdownV2" ? escapeMessage(message) : message
              )
            : message.text;
        yield* http.post(
            `${String(settings.telegramServerUrl ?? "https://api.telegram.org")}/bot${String(settings.telegramBotToken)}/sendMessage`,
            {
                chat_id: settings.telegramChatID,
                text,
                disable_notification: settings.telegramSendSilently ?? false,
                protect_content: settings.telegramProtectContent ?? false,
                link_preview_options: { is_disabled: true },
                ...(Boolean(settings.telegramMessageThreadID) && {
                    message_thread_id: settings.telegramMessageThreadID,
                }),
                ...(Boolean(settings.telegramUseTemplate) && parseMode !== "plain" && { parse_mode: parseMode }),
            }
        );
        return "Sent Successfully.";
    })
);
