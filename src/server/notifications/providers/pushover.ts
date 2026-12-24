import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { linkTo } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    pushoveruserkey: anySetting,
    pushoverapptoken: anySetting,
    pushoversounds: anySetting,
    pushoversounds_up: anySetting,
    pushoverpriority: anySetting,
    pushovertitle: anySetting,
    pushoverdevice: anySetting,
    pushoverttl: anySetting,
});

export default defineProvider(
    "pushover",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const link = yield* linkTo(monitor);
        const time = heartbeat ? `\n<b>Time (${heartbeat.timezone})</b>: ${heartbeat.localDateTime}` : "";
        // Every message but an up alert has the sound of a down alert.
        const sound = (heartbeat?.status === UP && settings.pushoversounds_up) || settings.pushoversounds;
        yield* http.post("https://api.pushover.net/1/messages.json", {
            message: text + time,
            user: settings.pushoveruserkey,
            token: settings.pushoverapptoken,
            sound,
            priority: settings.pushoverpriority,
            title: settings.pushovertitle,
            retry: "30",
            expire: "3600",
            html: 1,
            ...(link !== undefined && { url: link, url_title: "Link to Monitor" }),
            ...(Boolean(settings.pushoverdevice) && { device: settings.pushoverdevice }),
            ...(Boolean(settings.pushoverttl) && { ttl: settings.pushoverttl }),
        });
        return "Sent Successfully.";
    })
);
