import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { linkTo } from "@/server/notifications/message";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ alertNowWebhookURL: anySetting });

function eventOf({ monitor, heartbeat }: Message) {
    const id = `iglo.monitor-${String(monitor?.id)}`;
    if (heartbeat?.status === UP) {
        return { prefix: `[${monitor?.name}] ✅ Application is back online`, status: "close", type: "INFO", id };
    }
    if (heartbeat?.status === DOWN) {
        return { prefix: `[${monitor?.name}] 🔴 Application went down`, status: "open", type: "ERROR", id };
    }
    // A message without an alert has the date as its ID.
    return { prefix: "", status: "open", type: "ERROR", id: new Date().toISOString().slice(0, 10).replaceAll("-", "") };
}

export default defineProvider(
    "AlertNow",
    Settings,
    Effect.fnUntraced(function* ({ alertNowWebhookURL }, message) {
        const http = yield* OutgoingHttp;
        const event = eventOf(message);
        const link = yield* linkTo(message.monitor);
        const summary = `${event.prefix} - ${message.text}${link === undefined ? "" : ` >> ${link}`}`;
        yield* http.post(alertNowWebhookURL, {
            summary,
            status: event.status,
            event_type: event.type,
            event_id: event.id,
        });
        return "Sent Successfully.";
    })
);
