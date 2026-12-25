import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import { avatarFor, contentOf, embedFor, parseAddress } from "@/server/notifications/webhook-embeds";

const Settings = Schema.Struct({
    discordWebhookUrl: anySetting,
    discordUsername: anySetting,
    discordPrefixMessage: anySetting,
    discordMessageFormat: anySetting,
    // Older versions had this in place of a format.
    discordUseMessageTemplate: anySetting,
    discordMessageTemplate: anySetting,
    discordChannelType: anySetting,
    discordSuppressNotifications: anySetting,
    threadId: anySetting,
    postName: anySetting,
    disableUrl: anySetting,
});

/** https://discord.com/developers/docs/resources/message#message-object-message-flags */
const SUPPRESS_NOTIFICATIONS = 1 << 12;

export default defineProvider(
    "discord",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const { monitor, heartbeat } = message;
        const http = yield* OutgoingHttp;
        const address = yield* parseAddress(settings.discordWebhookUrl);
        if (settings.discordChannelType === "postToThread") {
            address.searchParams.append("thread_id", String(settings.threadId));
        }
        const username = settings.discordUsername || "iglo.monitor";
        const avatar = yield* avatarFor(address.href);
        // Without it, Discord reports success for a message that it did not save.
        address.searchParams.set("wait", "true");
        const { href } = address;
        const post = settings.discordChannelType === "createNewForumPost" ? { thread_name: settings.postName } : {};
        const flags = settings.discordSuppressNotifications ? { flags: SUPPRESS_NOTIFICATIONS } : {};
        const format = settings.discordMessageFormat || (settings.discordUseMessageTemplate ? "custom" : "normal");
        const content = yield* contentOf(format, settings.discordMessageTemplate, message);
        if (content !== undefined || !monitor || !heartbeat) {
            yield* http.post(href, { username, content, ...avatar, ...post, ...flags });
            return "Sent Successfully.";
        }
        const embed = embedFor(monitor, heartbeat, {
            hidesAddress: Boolean(settings.disableUrl),
            timestamp: heartbeat.time,
        });
        if (!embed) {
            return "No action required";
        }
        const { discordPrefixMessage: prefix } = settings;
        yield* http.post(href, {
            username,
            embeds: [embed],
            ...avatar,
            ...post,
            content: prefix || undefined,
            ...flags,
        });
        return "Sent Successfully.";
    })
);
