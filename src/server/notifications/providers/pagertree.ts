import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    pagertreeIntegrationUrl: anySetting,
    pagertreeUrgency: anySetting,
    pagertreeAutoResolve: anySetting,
});

export default defineProvider(
    "PagerTree",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const isUp = heartbeat?.status === UP;
        if (isUp && settings.pagertreeAutoResolve !== "resolve") {
            return "No action required";
        }
        const alertTitle = heartbeat?.status === DOWN ? `iglo.monitor Monitor "${monitor?.name}" is DOWN` : text;
        const { statusText } = yield* http.post(
            settings.pagertreeIntegrationUrl,
            {
                event_type: isUp ? "resolve" : "create",
                id: heartbeat?.monitorID || "iglo-monitor",
                title: isUp ? null : alertTitle,
                urgency: settings.pagertreeUrgency,
                heartbeat,
                monitor,
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return `PagerTree notification succeed: ${statusText}`;
    })
);
