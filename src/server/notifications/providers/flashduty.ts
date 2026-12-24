import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { linkTo, targetOf } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ flashdutyIntegrationKey: Schema.String, flashdutySeverity: anySetting });

export default defineProvider(
    "FlashDuty",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const { flashdutyIntegrationKey: key, flashdutySeverity: severity } = settings;
        const isUp = heartbeat?.status === UP;
        const link = yield* linkTo(monitor);
        const title = heartbeat ? `iglo.monitor Monitor ${isUp ? "✅ Up" : "🔴 Down"}` : "iglo.monitor Alert";
        const check = monitor ? monitor.name : "https://flashcat.cloud";
        const status = isUp ? "Ok" : heartbeat && severity;
        yield* http.post(
            key.startsWith("http")
                ? key
                : `https://api.flashcat.cloud/event/push/alert/standard?integration_key=${key}`,
            {
                description: `[${title}] [${check}] ${heartbeat ? heartbeat.msg : text}`,
                title,
                event_status: status || "Info",
                alert_key: monitor?.id ? String(monitor.id) : Math.random().toString(36).slice(7),
                labels: {
                    resource: monitor ? targetOf(monitor) : text,
                    check,
                    ...(link !== undefined && { monitor_url: link }),
                    ...Object.fromEntries((monitor?.tags ?? []).map(({ name, value }) => [name, value])),
                },
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
