import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { alertWithTime } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ pushbulletAccessToken: anySetting });

export default defineProvider(
    "pushbullet",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            "https://api.pushbullet.com/v2/pushes",
            { type: "note", ...alertWithTime(message) },
            {
                headers: {
                    "Access-Token": String(settings.pushbulletAccessToken),
                    "Content-Type": "application/json",
                },
            }
        );
        return "Sent Successfully.";
    })
);
