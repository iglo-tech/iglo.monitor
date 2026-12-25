import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, textOr } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    Whatsapp360messengerAuthToken: anySetting,
    Whatsapp360messengerRecipient: anySetting,
    Whatsapp360messengerGroupIds: anySetting,
    // Older versions had a single group.
    Whatsapp360messengerGroupId: anySetting,
    Whatsapp360messengerUseTemplate: anySetting,
    Whatsapp360messengerTemplate: anySetting,
});

const isGroup = Schema.is(Schema.Struct({ id: Schema.Unknown }));

const listOf = (text: string) =>
    text
        .split(/[;,]/)
        .map((item) => item.trim())
        .filter(Boolean);

/** The IDs of the chosen groups. The form stored them as a list of texts or objects, or as one text. */
function groupsOf(groups: unknown) {
    if (Array.isArray(groups)) {
        return groups
            .map((group: unknown) => (isGroup(group) ? String(group.id || "") : typeof group === "string" ? group : ""))
            .map((id) => id.trim())
            .filter(Boolean);
    }
    return typeof groups === "string" ? listOf(groups) : [];
}

/** These templates have their own, smaller language. */
function render(template: string, { text, monitor }: Message) {
    const withMonitor = monitor
        ? template
              .replaceAll("{{ monitorJSON['name'] }}", () => monitor.name || "")
              .replaceAll("{{ monitorJSON['url'] }}", () => monitor.url || "")
        : template;
    return withMonitor
        .replaceAll("{{ msg }}", () => text)
        .replaceAll(/{% if monitorJSON %}([\s\S]*?){% endif %}/g, monitor ? "$1" : "");
}

export default defineProvider(
    "Whatsapp360messenger",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const template = settings.Whatsapp360messengerUseTemplate && settings.Whatsapp360messengerTemplate;
        const text = template && typeof template === "string" ? render(template, message) : message.text;
        const recipients = listOf(yield* textOr(settings.Whatsapp360messengerRecipient, ""));
        const groups = groupsOf(settings.Whatsapp360messengerGroupIds || settings.Whatsapp360messengerGroupId);
        const headers = {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: `Bearer ${String(settings.Whatsapp360messengerAuthToken)}`,
        };
        const sendAll = Effect.fnUntraced(function* (path: string, bodies: ReadonlyArray<object>) {
            // One that fails must not interrupt the others.
            const results = yield* Effect.forEach(
                bodies,
                (body) => Effect.exit(http.post(`https://api.360messenger.com/v2/${path}`, body, { headers })),
                { concurrency: "unbounded" }
            );
            yield* Effect.all(results, { discard: true });
        });

        if (recipients.length + groups.length === 0) {
            return yield* failWith("No recipient or group specified");
        }
        yield* sendAll(
            "sendMessage",
            recipients.map((phonenumber) => ({ phonenumber, text }))
        );
        yield* sendAll(
            "sendGroup",
            groups.map((groupId) => ({ groupId, text }))
        );
        const receivers = [
            recipients.length > 0 && `${recipients.length} recipient(s)`,
            groups.length > 0 && `${groups.length} group(s)`,
        ];
        return `Sent Successfully. (Sent to ${receivers.filter(Boolean).join(" and ")})`;
    })
);
