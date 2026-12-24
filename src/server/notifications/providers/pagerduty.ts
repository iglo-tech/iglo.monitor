import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { linkTo, targetOf } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    pagerdutyIntegrationUrl: anySetting,
    pagerdutyIntegrationKey: anySetting,
    pagerdutyPriority: anySetting,
    pagerdutyAutoResolve: anySetting,
});

export default defineProvider(
    "PagerDuty",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const isUp = heartbeat?.status === UP;
        if (isUp && settings.pagerdutyAutoResolve === "0") {
            return "no action required";
        }
        const link = yield* linkTo(monitor);
        const title = heartbeat ? `iglo.monitor Monitor ${isUp ? "✅ Up" : "🔴 Down"}` : "iglo.monitor Alert";
        const name = monitor?.name ? ` [${monitor.name}]` : "";
        yield* http.post(
            settings.pagerdutyIntegrationUrl,
            {
                payload: {
                    summary: `[${title}]${name} ${heartbeat ? heartbeat.msg : text}`,
                    severity: settings.pagerdutyPriority || "warning",
                    source: monitor ? targetOf(monitor) : "iglo.monitor Test Button",
                },
                routing_key: settings.pagerdutyIntegrationKey,
                event_action: isUp ? settings.pagerdutyAutoResolve : "trigger",
                dedup_key: `iglo.monitor/${monitor?.id || "test"}`,
                ...(link !== undefined && { client: "iglo.monitor", client_url: link }),
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
