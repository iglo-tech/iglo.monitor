import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import { linkTo } from "@/server/notifications/message";
import { adoptBaseURL } from "@/server/notifications/old-base-url";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    rocketwebhookURL: anySetting,
    rocketchannel: anySetting,
    rocketusername: anySetting,
    rocketiconemo: anySetting,
    /** The address of this server, from an old version. */
    rocketbutton: Schema.optional(Schema.Json),
});

export default defineProvider(
    "rocket.chat",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const sender = {
            channel: settings.rocketchannel,
            username: settings.rocketusername,
            icon_emoji: settings.rocketiconemo,
        };
        if (!heartbeat) {
            yield* http.post(settings.rocketwebhookURL, { text, ...sender });
            return "Sent Successfully.";
        }
        if (settings.rocketbutton) {
            yield* adoptBaseURL(settings.rocketbutton);
        }
        yield* http.post(settings.rocketwebhookURL, {
            text: "iglo.monitor Alert",
            ...sender,
            attachments: [
                {
                    title: `iglo.monitor Alert *Time (${heartbeat.timezone})*\n${heartbeat.localDateTime}`,
                    text: `*Message*\n${text}`,
                    color: heartbeat.status === DOWN ? "#ff0000" : "#32cd32",
                    title_link: yield* linkTo(monitor),
                },
            ],
        });
        return "Sent Successfully.";
    })
);
