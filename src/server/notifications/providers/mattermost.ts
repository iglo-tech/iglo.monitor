import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    mattermostWebhookUrl: anySetting,
    mattermostusername: anySetting,
    mattermostchannel: anySetting,
    mattermosticonemo: anySetting,
    mattermosticonurl: anySetting,
});

/** The owner can enter two emojis, for up and for down, with a space between them. */
function emojisOf(emoji: unknown) {
    const [online, offline] = typeof emoji === "string" ? emoji.split(" ") : [];
    return offline === undefined ? {} : { online, offline };
}

function changeOf(heartbeat: HeartbeatDetails, emoji: unknown) {
    const emojis = emojisOf(emoji);
    const error = { short: false, title: "Error", value: heartbeat.msg };
    if (heartbeat.status === DOWN) {
        return { icon: emojis.offline || emoji, field: error, status: "down.", color: "#FF0000" };
    }
    if (heartbeat.status === UP) {
        const ping = { short: false, title: "Ping", value: `${heartbeat.ping}ms` };
        return { icon: emojis.online || emoji, field: ping, status: "up!", color: "#32CD32" };
    }
    return { icon: emoji, field: error, status: "unknown", color: "#000000" };
}

function alertOf(monitor: MonitorDetails | null, heartbeat: HeartbeatDetails, emoji: unknown) {
    const change = changeOf(heartbeat, emoji);
    return {
        icon: change.icon,
        attachment: {
            fallback: `Your ${monitor?.pathName} service went ${change.status}`,
            color: change.color,
            title: `${monitor?.pathName} service went ${change.status}`,
            title_link: monitor?.url,
            fields: [
                change.field,
                { short: true, title: `Time (${heartbeat.timezone})`, value: heartbeat.localDateTime },
            ],
        },
    };
}

export default defineProvider(
    "mattermost",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const username = settings.mattermostusername || "iglo.monitor";
        if (!heartbeat) {
            yield* http.post(settings.mattermostWebhookUrl, { username, text });
            return "Sent Successfully.";
        }
        const { icon, attachment } = alertOf(monitor, heartbeat, settings.mattermosticonemo);
        const channel = settings.mattermostchannel;
        yield* http.post(settings.mattermostWebhookUrl, {
            username: `${monitor?.name} ${String(username)}`,
            channel: typeof channel === "string" ? channel.toLowerCase() : undefined,
            icon_emoji: icon,
            icon_url: settings.mattermosticonurl,
            attachments: [attachment],
        });
        return "Sent Successfully.";
    })
);
