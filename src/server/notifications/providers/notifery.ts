import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { linkTo } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ notiferyApiKey: anySetting, notiferyTitle: anySetting, notiferyGroup: anySetting });

export default defineProvider(
    "notifery",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const link = yield* linkTo(monitor);
        yield* http.post(
            "https://api.notifery.com/event",
            {
                title: settings.notiferyTitle || "iglo.monitor Alert",
                message: link === undefined ? text : `${text}\n\nMonitor: ${link}`,
                ...(Boolean(settings.notiferyGroup) && { group: settings.notiferyGroup }),
                ...(heartbeat && { code: heartbeat.status === UP ? 0 : 1 }),
                ...(Boolean(heartbeat?.ping) && { duration: heartbeat?.ping }),
            },
            { headers: { "Content-Type": "application/json", "x-api-key": String(settings.notiferyApiKey) } }
        );
        return "Sent Successfully.";
    })
);
