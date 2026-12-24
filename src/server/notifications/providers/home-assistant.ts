import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    homeAssistantUrl: Schema.String,
    longLivedAccessToken: anySetting,
    notificationService: anySetting,
});

const ICON = "https://raw.githubusercontent.com/iglo-tech/iglo.monitor/main/public/icon.png";

export default defineProvider(
    "HomeAssistant",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const service = settings.notificationService || "notify";
        const baseURL = settings.homeAssistantUrl.trim().replace(/\/*$/, "");
        yield* http.post(
            `${baseURL}/api/services/notify/${String(service)}`,
            {
                title: "iglo.monitor",
                message: text,
                ...(service !== "persistent_notification" && {
                    data: { name: monitor?.name, status: heartbeat?.status, channel: "iglo.monitor", icon_url: ICON },
                }),
            },
            {
                headers: {
                    Authorization: `Bearer ${String(settings.longLivedAccessToken)}`,
                    "Content-Type": "application/json",
                },
            }
        );
        return "Sent Successfully.";
    })
);
