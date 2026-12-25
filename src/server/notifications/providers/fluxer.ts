import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import { avatarFor, contentOf, embedFor, parseAddress } from "@/server/notifications/webhook-embeds";

const Settings = Schema.Struct({
    fluxerWebhookUrl: anySetting,
    fluxerUsername: anySetting,
    fluxerPrefixMessage: anySetting,
    fluxerMessageFormat: anySetting,
    // Older versions had this in place of a format.
    fluxerUseMessageTemplate: anySetting,
    fluxerMessageTemplate: anySetting,
    disableUrl: anySetting,
});

export default defineProvider(
    "fluxer",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const { monitor, heartbeat } = message;
        const http = yield* OutgoingHttp;
        const { href } = yield* parseAddress(settings.fluxerWebhookUrl);
        const username = settings.fluxerUsername || "iglo.monitor";
        const avatar = yield* avatarFor(href);
        const format = settings.fluxerMessageFormat || (settings.fluxerUseMessageTemplate ? "custom" : "normal");
        const content = yield* contentOf(format, settings.fluxerMessageTemplate, message);
        if (content !== undefined || !monitor || !heartbeat) {
            yield* http.post(href, { username, content, ...avatar });
            return "Sent Successfully.";
        }
        const embed = embedFor(monitor, heartbeat, { hidesAddress: Boolean(settings.disableUrl) });
        if (!embed) {
            return "No action required";
        }
        const { fluxerPrefixMessage: prefix } = settings;
        yield* http.post(href, { username, embeds: [embed], ...avatar, content: prefix || undefined });
        return "Sent Successfully.";
    })
);
